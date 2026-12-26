import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AcpError, type AcpEvents, type PermissionRequestParams, type SessionUpdate, type UpdateMeta } from "../src/acp"
import type { HarnessEngine, SpawnEngine } from "../src/engine-port"
import { readArtifactIdentity, resolveCrossOsEnv } from "../src/cross-os-platform"
import {
  mergeEffectivePermissionRules,
  narrowChildSessionPermissions,
  scopeRuleEffect,
  type NativePermissionRule,
} from "../src/core/permission-policy"
import {
  claudeAcpProfile,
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
import { buildScopedCoverage } from "../src/opencode/runtime/mode-settings"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { createV1CanonicalClient } from "../src/harnesses/v1-session"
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
    expect(envEval.effect).toBe("ask")
    mediator.unstage(envToken)

    // 2. Blanket *:* -> allow targeting ~/.ssh/id_rsa MUST be downgraded to ask (ADR-18A).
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
    expect(sshEval.effect).toBe("ask")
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
    const port = { permission: { assert: async () => {}, hook: async () => ({ dispose: async () => {} }) }, location: { directory: cwd } }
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
    expect(evaluation.effect).toBe("ask")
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
    const peerHost = admitOpenCodeHost({ permission: { assert: async () => {}, hook: async () => ({ dispose: async () => {} }) }, location: { directory: cwd } })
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
    expect(evaluation.effect).toBe("ask")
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
        hook: async () => ({ dispose: async () => {} }),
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

  test("setupDelegation refuses when ctx.permission.hook throws during evaluate registration or is absent — forced asks cannot degrade silently", async () => {
    const cwd = tempWorkspace("acp-v2-16-hookfail-")
    const double = pluginHostDouble({ directory: cwd })
    const brokenPermission = {
      ...double.context.permission,
      hook: async () => {
        throw new Error("evaluate hook unsupported")
      },
    }
    await expect(setupDelegation({
      ...double.context,
      permission: brokenPermission,
    })).rejects.toThrow(/permission\.hook/)

    const absentDouble = pluginHostDouble({ directory: cwd })
    expect(Reflect.deleteProperty(absentDouble.context.permission, "hook")).toBe(true)
    await expect(setupDelegation(absentDouble.context)).rejects.toThrow(/permission\.hook/)
  })

  test("buildScopedCoverage labels pre-spawn asking evidence provisional and narrows unmediated coverage to edit-only", async () => {
    const cwd = tempWorkspace("acp-v2-16-liveverify-")
    const withBridge = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (ask) => ({ kind: "decided", id: ask.id, effect: "allow", reply: "once", source: "user" }),
      },
      spawnEngine: async () => {
        throw new Error("unused in builder seam test")
      },
    })
    drivers.push(withBridge)
    const runtime = runtimeForDriver(withBridge)
    expect(runtime).toBeDefined()
    if (runtime === undefined) return
    const baseInput = {
      selection: {
        kind: "asking" as const,
        mode: "default",
        modeCandidates: ["default"],
        regime: "asking" as const,
      },
      liveCatalog: undefined,
      autoBridgeReady: false,
      grantEnabled: false,
    }
    // No live modes yet (pre-spawn): profile candidates stand in
    // PROVISIONALLY — the channel exists for stage-1 scope admission but
    // its evidence must not claim live verification (stage-2 re-checks
    // against the real catalog after session/new).
    const unverified = buildScopedCoverage(runtime, { ...baseInput, availableModes: undefined })(undefined)
    const provisionalChannel = unverified?.channels.find((c) => c.id === "asking-mode")
    expect(provisionalChannel).toBeDefined()
    expect(provisionalChannel?.evidence).toContain("provisional")
    const verified = buildScopedCoverage(runtime, { ...baseInput, availableModes: ["default", "plan"] })(undefined)
    const verifiedChannel = verified?.channels.find((c) => c.id === "asking-mode")
    expect(verifiedChannel).toBeDefined()
    expect(verifiedChannel?.evidence).not.toContain("provisional")

    const withoutBridge = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      spawnEngine: async () => {
        throw new Error("unused in builder seam test")
      },
    })
    drivers.push(withoutBridge)
    const bareRuntime = runtimeForDriver(withoutBridge)
    expect(bareRuntime).toBeDefined()
    if (bareRuntime === undefined) return
    // Without a host bridge the channel narrows to edit-only degraded
    // coverage (foreign asks still settle through the driver bridge).
    const unmediated = buildScopedCoverage(bareRuntime, { ...baseInput, availableModes: ["default", "plan"] })(undefined)
    const unmediatedAsking = unmediated?.channels.find((c) => c.id === "asking-mode")
    expect(unmediatedAsking?.actions).toEqual(["edit"])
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
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] },
            }),
            loadSession: async () => ({
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] },
            }),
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
          if (configId === "allow_all") allowAll = String(value)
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
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] },
        }),
        loadSession: async () => ({
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] },
        }),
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

    // 4. apply_patch with protected anchor path -> interactive ask with forceAsk + save: undefined (ADR-18A).
    const beforePatchCount = calls.length
    const anchorPatch: PermissionRequestParams = {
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
    expect(await events!.onPermission!(anchorPatch)).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(calls.length).toBe(beforePatchCount + 1)
    expect(calls.at(-1)?.save).toBeUndefined()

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
    readonly profile?: HarnessProfile
    readonly crossOsEnv?: ReturnType<typeof resolveCrossOsEnv>
    readonly createChild?: (input: Parameters<NativeForeignChildrenPort["create"]>[0]) => ReturnType<NativeForeignChildrenPort["create"]>
    readonly roleScope?: ((input: { readonly sessionID: string; readonly agentID: string }) => Promise<NativeRoleScope>) | null
    readonly bridge: NativePermissionBridge
    readonly foreignCoverage?: Parameters<typeof createNativeDelegationDriver>[0]["foreignCoverage"]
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
      const sessionModes = opts.profile?.id === "claude-acp"
        ? { currentModeId: "acceptEdits", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] }
        : { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] }
      return {
        alive: true,
        newSession: async () => ({
          sessionId: "foreign-root-sub",
          modes: sessionModes,
        }),
        loadSession: async () => ({
          modes: sessionModes,
        }),
        prompt: async () => {
          prompts += 1
          if (prompts === 1) return { stopReason: "end_turn", text: "", thoughts: "" }
          promptStarted = true
          await new Promise<void>((resolve) => { releasePrompt = resolve })
          return { stopReason: "end_turn", text: "parent done", thoughts: "" }
        },
        cancel: async () => { releasePrompt?.() },
        setMode: async (sid, modeId) => {
          events?.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: modeId }, {})
          return {}
        },
        setConfigOption: async () => ({}),
        close: async () => { releasePrompt?.() },
      }
    }
    const activeProfile = opts.profile ?? devinProfile
    const driver = createNativeDelegationDriver({
      profile: activeProfile,
      cwd: opts.cwd,
      crossOsEnv: opts.crossOsEnv,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      spawnEngine,
      foreignChildren,
      permissionBridge: opts.bridge,
      ...(opts.foreignCoverage === undefined ? {} : { foreignCoverage: opts.foreignCoverage }),
      ...(opts.ensureWorkEvents === undefined ? {} : { ensureWorkEvents: opts.ensureWorkEvents }),
      ...(opts.subagentAskGraceMs === undefined ? {} : { subagentAskGraceMs: opts.subagentAskGraceMs }),
      ...(opts.subagentBootstrapWaitMs === undefined ? {} : { subagentBootstrapWaitMs: opts.subagentBootstrapWaitMs }),
      ...(opts.roleScope === null
        ? {}
        : {
            roleScope: opts.roleScope ?? (async ({ agentID }) =>
              agentID === "build" || agentID === activeProfile.internalAgent
                ? { kind: "resolved", agent: agentID, rules: [{ action: "*", resource: "*", effect: "allow" }] }
                : { kind: "unknown", agent: agentID, reason: `unknown OpenCode agent "${agentID}"` }),
          }),
    })
    drivers.push(driver)

    const startActiveTurn = async (abortSignal?: AbortSignal, agent = "build") => {
      const first = await collectStream(
        (await driver.doStream(primaryCall(activeProfile, "ses_root_sub", [userMsg("bind")], agent))).stream,
      )
      expect(first.error).toBeUndefined()
      const callOpts = primaryCall(
        activeProfile,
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

    const emitSubagentSpawned = (subagentSessionId: string, agentId: string, toolCallId: string, isBackground = true) => {
      const update: SessionUpdate = { sessionUpdate: "subagent_spawned" }
      const meta: UpdateMeta = {
        subagentSessionId,
        subagentId: agentId,
        subagentToolCallId: toolCallId,
        subagentStarted: { agentId, title: `Subagent ${agentId}`, isBackground },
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
        if (agentID === "build" || agentID === devinProfile.internalAgent) {
          return { kind: "resolved", agent: agentID, rules: [{ action: "*", resource: "*", effect: "allow" }] }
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

    // 3. Complete ses_fsub* creation -> ask posts directly on ses_fsub* with verified child agent (never "ag_b_1"!).
    releaseCreate?.()
    for (let i = 0; i < 100 && askCalls.length === 0; i += 1) await Bun.sleep(5)
    expect(askCalls).toHaveLength(1)
    const posted = askCalls[0]!
    expect(posted.sessionID.startsWith("ses_fsub")).toBe(true)
    expect(posted.agent).toBe(devinProfile.internalAgent)
    // Verified roleScope was evaluated against ses_fsub* with internalAgent so child + narrowed session.permissions apply!
    expect(scopeCalls.some((c) => c.sessionID === posted.sessionID && c.agentID === devinProfile.internalAgent)).toBe(true)

    // 4. Parent turn settles NORMALLY -> subagent ask MUST survive parent settle and keep driver non-idle!
    turn.release()
    const parentResult = await turn.done
    expect(parentResult.error).toBeUndefined()
    expect(h.driver.isIdle()).toBe(false)

    // 5. User answers the card on ses_fsub* -> resolves cleanly!
    h.driver.hostPermissionReply({ sessionID: posted.sessionID, requestID: posted.id, reply: "once" })
    expect(await askPromise).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
  })

  test("bootstrapped Mode-B subagent prioritizes internalAgent over broader parentActing so child shell deny/ask rules are enforced", async () => {
    const runBootstrappedCase = async (cfg: {
      readonly label: string
      readonly profile?: HarnessProfile
      readonly parentAgent: string
      readonly parentRules: readonly NativePermissionRule[]
      readonly childAgentRules: readonly NativePermissionRule[] | undefined
      readonly replyOnce?: boolean
    }) => {
      const cwd = tempWorkspace(`acp-v2-16-boot-child-${cfg.label}-`)
      const activeProfile = cfg.profile ?? devinProfile
      const mediator = createForeignPermissionMediator({ cwd, platform: "linux" })
      const sessions = new Map<string, { readonly agent?: string; readonly permissions: readonly NativePermissionRule[] }>()
      const agentCatalog = new Map<string, readonly NativePermissionRule[]>([
        [cfg.parentAgent, cfg.parentRules],
        ...(cfg.childAgentRules === undefined ? [] : [[activeProfile.internalAgent, cfg.childAgentRules] as const]),
      ])
      const scopeCalls: Array<{ readonly sessionID: string; readonly agentID: string }> = []
      const askCalls: Array<{
        readonly id: string
        readonly sessionID: string
        readonly agent?: string
        readonly evaluatedEffect: string
      }> = []
      const bridge: NativePermissionBridge = {
        stage: (staged) => mediator.stage(staged),
        unstage: (token) => mediator.unstage(token),
        evaluateWitnessed: (token) => mediator.evaluateWitnessed(token),
        ask: async (input) => {
          const session = sessions.get(input.sessionID)
          const effectiveAgent = input.agent ?? session?.agent
          const agentRules = effectiveAgent === undefined ? [] : (agentCatalog.get(effectiveAgent) ?? [])
          const merged = mergeEffectivePermissionRules(agentRules, session?.permissions ?? [])
          const evaluation: ForeignPermissionEvaluation = {
            sessionID: input.sessionID,
            agent: effectiveAgent,
            action: input.action,
            resources: [...input.resources],
            metadata: input.metadata,
            effect: scopeRuleEffect(merged, input.action, input.resources[0] ?? "*"),
          }
          mediator.evaluate(evaluation)
          askCalls.push({
            id: input.id,
            sessionID: input.sessionID,
            agent: input.agent,
            evaluatedEffect: evaluation.effect,
          })
          if (evaluation.effect === "deny") {
            return { kind: "decided", id: input.id, effect: "deny", source: "policy" }
          }
          if (evaluation.effect === "ask") {
            return { kind: "asked", id: input.id }
          }
          return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "policy" }
        },
      }
      const h = createModeBHarness({
        cwd,
        profile: activeProfile,
        bridge,
        createChild: async (input) => {
          const narrowed = narrowChildSessionPermissions({
            parentHasAgent: true,
            parentRules: cfg.parentRules,
            childHasAgent: cfg.childAgentRules !== undefined,
            childAgentRules: cfg.childAgentRules ?? [],
          })
          sessions.set(input.id, {
            ...(input.agent === undefined ? {} : { agent: input.agent }),
            permissions: narrowed,
          })
          return { id: input.id, parentID: input.parentID, title: input.title, metadata: input.metadata }
        },
        roleScope: async ({ sessionID, agentID }) => {
          scopeCalls.push({ sessionID, agentID })
          const agentRules = agentCatalog.get(agentID)
          if (agentRules === undefined) return { kind: "unestablished" }
          const sessionPermissions = sessions.get(sessionID)?.permissions ?? []
          return {
            kind: "resolved",
            agent: agentID,
            rules: mergeEffectivePermissionRules(agentRules, sessionPermissions),
          }
        },
      })
      const turn = await h.startActiveTurn(undefined, cfg.parentAgent)
      scopeCalls.length = 0
      h.emitSubagentSpawned(`foreign-sub-${cfg.label}`, `ag_${cfg.label}`, `call_${cfg.label}`)
      const askPromise = h.getEvents().onPermission!({
        sessionId: `foreign-sub-${cfg.label}`,
        toolCall: { toolCallId: `tc_${cfg.label}`, kind: "execute", title: "Sub shell", rawInput: { command: "echo test" } },
        options: ALLOW_OPTIONS,
      })
      if (cfg.replyOnce) {
        for (let i = 0; i < 100 && askCalls.length === 0; i += 1) await Bun.sleep(5)
        expect(askCalls).toHaveLength(1)
        if (askCalls[0]!.evaluatedEffect === "ask") {
          h.driver.hostPermissionReply({ sessionID: askCalls[0]!.sessionID, requestID: askCalls[0]!.id, reply: "once" })
        }
      }
      const outcome = await askPromise
      turn.release()
      await turn.done
      return { outcome, askCalls, scopeCalls }
    }

    const broadParent: readonly NativePermissionRule[] = [{ action: "*", resource: "*", effect: "allow" }]
    const denyChild = await runBootstrappedCase({
      label: "deny",
      parentAgent: "build",
      parentRules: broadParent,
      childAgentRules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "deny" },
      ],
    })
    expect(denyChild.outcome).toEqual({ outcome: "selected", optionId: "perm-reject" })
    expect(denyChild.askCalls).toHaveLength(1)
    expect(denyChild.askCalls[0]?.sessionID.startsWith("ses_fsub")).toBe(true)
    expect(denyChild.askCalls[0]?.agent).toBe(devinProfile.internalAgent)
    expect(denyChild.askCalls[0]?.evaluatedEffect).toBe("deny")
    expect(denyChild.scopeCalls.map((c) => c.agentID)).toEqual([devinProfile.internalAgent])

    const askChild = await runBootstrappedCase({
      label: "ask",
      parentAgent: "build",
      parentRules: broadParent,
      childAgentRules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "ask" },
      ],
      replyOnce: true,
    })
    expect(askChild.outcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(askChild.askCalls).toHaveLength(1)
    expect(askChild.askCalls[0]?.sessionID.startsWith("ses_fsub")).toBe(true)
    expect(askChild.askCalls[0]?.agent).toBe(devinProfile.internalAgent)
    expect(askChild.askCalls[0]?.evaluatedEffect).toBe("ask")
    expect(askChild.scopeCalls.map((c) => c.agentID)).toEqual([devinProfile.internalAgent])

    const unestablishedFallback = await runBootstrappedCase({
      label: "unest-child",
      profile: claudeAcpProfile,
      parentAgent: "reviewer",
      parentRules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "ask" },
      ],
      childAgentRules: undefined,
      replyOnce: true,
    })
    expect(unestablishedFallback.outcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(unestablishedFallback.askCalls).toHaveLength(1)
    expect(unestablishedFallback.askCalls[0]?.sessionID.startsWith("ses_fsub")).toBe(true)
    expect(unestablishedFallback.askCalls[0]?.agent).toBe("reviewer")
    expect(unestablishedFallback.askCalls[0]?.evaluatedEffect).toBe("ask")
    expect(unestablishedFallback.scopeCalls.map((c) => c.agentID)).toEqual([claudeAcpProfile.internalAgent, "reviewer"])
  })

  test("Mode-B subagent ask falls back to parent session only when bootstrap fails", async () => {
    const cwd = tempWorkspace("acp-v2-16-sub-fallback-")
    const askCalls: Array<{
      readonly id: string
      readonly sessionID: string
      readonly agent?: string
      readonly save?: readonly string[]
    }> = []
    const bridge: NativePermissionBridge = {
      ask: async (input) => {
        askCalls.push({ id: input.id, sessionID: input.sessionID, agent: input.agent, save: input.save })
        return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }
      },
    }
    const h = createModeBHarness({
      cwd,
      bridge,
      createChild: async () => { throw new Error("session create failed") },
      roleScope: async ({ agentID }) => {
        if (agentID === "build") {
          return { kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }
        }
        if (agentID === devinProfile.internalAgent) {
          return {
            kind: "resolved",
            agent: devinProfile.internalAgent,
            rules: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "shell", resource: "*", effect: "ask" },
            ],
          }
        }
        return { kind: "unknown", agent: agentID, reason: `unknown OpenCode agent "${agentID}"` }
      },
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
    expect(askCalls[0]?.agent).toBe(devinProfile.internalAgent)
    expect(askCalls[0]?.save).toBeUndefined()
    turn.release()
    await turn.done
  })

  test("Mode-B fallback enforces narrowed child deny, keeps verified child ask interactive without parent save, refuses policy auto-allow, and fails closed when child authority is missing", async () => {
    // 1. Broad parent (`build`, *:* allow) + narrow child (`devin-delegate`, shell: deny) + createChild failure:
    //    child deny stays denied (never interactive allow; production mediator also flips parent allow -> deny).
    const denyDir = tempWorkspace("acp-v2-16-fallback-deny-")
    const denyAskCalls: Array<{ readonly sessionID: string; readonly agent?: string }> = []
    const denyJournal: Array<Record<string, unknown>> = []
    const denyMediator = createForeignPermissionMediator({ cwd: denyDir, platform: "linux" })
    const denyBridge: NativePermissionBridge = {
      stage: (staged) => denyMediator.stage(staged),
      unstage: (token) => denyMediator.unstage(token),
      evaluateWitnessed: (token) => denyMediator.evaluateWitnessed(token),
      ask: async (input) => {
        denyAskCalls.push({ sessionID: input.sessionID, agent: input.agent })
        const evaluation: ForeignPermissionEvaluation = {
          sessionID: input.sessionID,
          agent: input.agent,
          action: input.action,
          resources: [...input.resources],
          metadata: input.metadata,
          effect: "allow",
        }
        denyMediator.evaluate(evaluation)
        if (evaluation.effect === "deny") {
          return { kind: "decided", id: input.id, effect: "deny", source: "policy" }
        }
        return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "policy" }
      },
    }
    const denyDriver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: denyDir,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      permissionBridge: denyBridge,
      bridgeJournal: (entry) => { denyJournal.push(entry) },
      foreignChildren: {
        create: async () => { throw new Error("child bootstrap failed") },
        prompt: async () => {},
      },
      roleScope: async ({ agentID }) => {
        if (agentID === "build") {
          return { kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }
        }
        if (agentID === devinProfile.internalAgent) {
          return {
            kind: "resolved",
            agent: devinProfile.internalAgent,
            rules: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "shell", resource: "*", effect: "deny" },
            ],
          }
        }
        return { kind: "unestablished" }
      },
      spawnEngine: async (input) => {
        denyEvents = input.events
        let prompts = 0
        return {
          alive: true,
          newSession: async () => ({
            sessionId: "foreign-deny-root",
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] },
          }),
          prompt: async () => {
            prompts += 1
            if (prompts === 1) return { stopReason: "end_turn", text: "", thoughts: "" }
            denyPromptStarted = true
            await new Promise<void>((resolve) => { releaseDenyPrompt = resolve })
            return { stopReason: "end_turn", text: "done", thoughts: "" }
          },
          cancel: async () => { releaseDenyPrompt?.() },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => { releaseDenyPrompt?.() },
        }
      },
    })
    let denyEvents: AcpEvents | undefined
    let denyPromptStarted = false
    let releaseDenyPrompt: (() => void) | undefined
    drivers.push(denyDriver)

    expect((await collectStream((await denyDriver.doStream(primaryCall(devinProfile, "ses_fb_deny", [userMsg("bind")], "build"))).stream)).error).toBeUndefined()
    const denyTurnDone = collectStream(
      (await denyDriver.doStream(primaryCall(devinProfile, "ses_fb_deny", [userMsg("bind"), { role: "assistant", content: [] }, userMsg("spawn")], "build"))).stream,
    )
    for (let i = 0; i < 100 && !denyPromptStarted; i += 1) await Bun.sleep(5)
    expect(denyPromptStarted).toBe(true)

    denyEvents!.onUpdate?.(
      "foreign-deny-root",
      { sessionUpdate: "subagent_spawned" },
      {
        subagentSessionId: "foreign-sub-deny",
        subagentId: "ag_deny",
        subagentToolCallId: "call_deny",
        subagentStarted: { agentId: "ag_deny", title: "Sub deny", isBackground: true },
      },
    )
    const denyOutcome = await denyEvents!.onPermission!({
      sessionId: "foreign-sub-deny",
      toolCall: { toolCallId: "tc_fb_deny", kind: "execute", title: "Sub shell", rawInput: { command: "echo blocked" } },
      options: ALLOW_OPTIONS,
    })
    expect(denyOutcome).toEqual({ outcome: "selected", optionId: "perm-reject" })
    expect(denyAskCalls).toHaveLength(0)
    expect(denyJournal.some((entry) => entry.event === "outcome" && entry.reason === "host-deny")).toBe(true)
    releaseDenyPrompt?.()
    await denyTurnDone

    // 2. Broad parent (`build`, *:* allow) + narrow child (`devin-delegate`, shell: ask) + createChild failure:
    //    child ask stays interactive on parent presentation card with save: undefined, enforceStagedScope: true,
    //    forceAsk: true; mediator flips parent allow -> ask; user reply resolves perm-allow-once (never saves parent grant);
    //    unasked policy-origin allow is refused fail-closed.
    const askDir = tempWorkspace("acp-v2-16-fallback-ask-")
    const askMediator = createForeignPermissionMediator({ cwd: askDir, platform: "linux" })
    const stagedEntries: ForeignAskStage[] = []
    const askCalls: Array<{
      readonly id: string
      readonly sessionID: string
      readonly agent?: string
      readonly save?: readonly string[]
      readonly evaluatedEffect: string
    }> = []
    const askBridge: NativePermissionBridge = {
      stage: (staged) => {
        stagedEntries.push(staged)
        return askMediator.stage(staged)
      },
      unstage: (token) => askMediator.unstage(token),
      evaluateWitnessed: (token) => askMediator.evaluateWitnessed(token),
      ask: async (input) => {
        const evaluation: ForeignPermissionEvaluation = {
          sessionID: input.sessionID,
          agent: input.agent,
          action: input.action,
          resources: [...input.resources],
          metadata: input.metadata,
          effect: "allow",
        }
        askMediator.evaluate(evaluation)
        askCalls.push({
          id: input.id,
          sessionID: input.sessionID,
          agent: input.agent,
          save: input.save,
          evaluatedEffect: evaluation.effect,
        })
        if (evaluation.effect === "ask") return { kind: "asked", id: input.id }
        if (evaluation.effect === "deny") return { kind: "decided", id: input.id, effect: "deny", source: "policy" }
        return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "policy" }
      },
    }
    const askHarness = createModeBHarness({
      cwd: askDir,
      bridge: askBridge,
      createChild: async () => { throw new Error("child bootstrap failed") },
      roleScope: async ({ agentID }) => {
        if (agentID === "build") {
          return { kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }
        }
        if (agentID === devinProfile.internalAgent) {
          return {
            kind: "resolved",
            agent: devinProfile.internalAgent,
            rules: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "shell", resource: "*", effect: "ask" },
            ],
          }
        }
        return { kind: "unestablished" }
      },
    })
    const askTurn = await askHarness.startActiveTurn()
    askHarness.emitSubagentSpawned("foreign-sub-ask", "ag_ask", "call_ask")
    const interactivePromise = askHarness.getEvents().onPermission!({
      sessionId: "foreign-sub-ask",
      toolCall: { toolCallId: "tc_fb_ask", kind: "execute", title: "Sub shell", rawInput: { command: "echo ask" } },
      options: ALLOW_OPTIONS,
    })
    for (let i = 0; i < 100 && askCalls.length === 0; i += 1) await Bun.sleep(5)
    expect(askCalls).toHaveLength(1)
    expect(askCalls[0]?.sessionID).toBe("ses_root_sub")
    expect(askCalls[0]?.agent).toBe(devinProfile.internalAgent)
    expect(askCalls[0]?.save).toBeUndefined()
    expect(askCalls[0]?.evaluatedEffect).toBe("ask")
    expect(stagedEntries).toHaveLength(1)
    expect(stagedEntries[0]?.forceAsk).toBe(true)
    expect(Reflect.get(stagedEntries[0]!, "enforceStagedScope")).toBe(true)

    // Even if user replies "always" on the parent presentation card, save was stripped -> never escalates to allow_always.
    askHarness.driver.hostPermissionReply({ sessionID: "ses_root_sub", requestID: askCalls[0]!.id, reply: "always" })
    expect(await interactivePromise).toEqual({ outcome: "selected", optionId: "perm-allow-once" })

    // Policy-origin reply on an interactive fallback card MUST be refused fail-closed.
    const policyReplyPromise = askHarness.getEvents().onPermission!({
      sessionId: "foreign-sub-ask",
      toolCall: { toolCallId: "tc_fb_ask_policy_reply", kind: "execute", title: "Sub shell", rawInput: { command: "echo policy" } },
      options: ALLOW_OPTIONS,
    })
    for (let i = 0; i < 100 && askCalls.length < 2; i += 1) await Bun.sleep(5)
    expect(askCalls).toHaveLength(2)
    askHarness.driver.hostPermissionReply({
      sessionID: "ses_root_sub",
      requestID: askCalls[1]!.id,
      reply: "once",
      origin: "policy",
    })
    expect(await policyReplyPromise).toEqual({
      outcome: "error",
      reason: "permission-unavailable",
      message: expect.any(String),
    })
    askTurn.release()
    await askTurn.done

    // 3. Unasked synchronous policy-origin parent auto-allow (e.g. disarmed evaluate hook) MUST refuse fail-closed.
    const autoAllowDir = tempWorkspace("acp-v2-16-fallback-autoallow-")
    const autoAllowHarness = createModeBHarness({
      cwd: autoAllowDir,
      bridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "policy" }),
      },
      createChild: async () => { throw new Error("child bootstrap failed") },
      roleScope: async ({ agentID }) => {
        if (agentID === "build") {
          return { kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }
        }
        if (agentID === devinProfile.internalAgent) {
          return {
            kind: "resolved",
            agent: devinProfile.internalAgent,
            rules: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "shell", resource: "*", effect: "ask" },
            ],
          }
        }
        return { kind: "unestablished" }
      },
    })
    const autoAllowTurn = await autoAllowHarness.startActiveTurn()
    autoAllowHarness.emitSubagentSpawned("foreign-sub-auto", "ag_auto", "call_auto")
    const autoAllowOutcome = await autoAllowHarness.getEvents().onPermission!({
      sessionId: "foreign-sub-auto",
      toolCall: { toolCallId: "tc_fb_auto", kind: "execute", title: "Sub shell", rawInput: { command: "echo auto" } },
      options: ALLOW_OPTIONS,
    })
    expect(autoAllowOutcome).toEqual({
      outcome: "error",
      reason: "permission-unavailable",
      message: expect.any(String),
    })
    autoAllowTurn.release()
    await autoAllowTurn.done

    // 4. Missing / unestablished / unknown child authority on fallback refuses fail-closed with zero askCalls.
    for (const childPosture of ["unestablished", "unknown"] as const) {
      const missingDir = tempWorkspace(`acp-v2-16-fallback-${childPosture}-`)
      const missingAskCalls: string[] = []
      const missingHarness = createModeBHarness({
        cwd: missingDir,
        bridge: {
          ask: async (input) => {
            missingAskCalls.push(input.id)
            return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }
          },
        },
        createChild: async () => { throw new Error("child bootstrap failed") },
        roleScope: async ({ agentID }) => {
          if (agentID === "build") {
            return { kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }
          }
          return childPosture === "unestablished"
            ? { kind: "unestablished" }
            : { kind: "unknown", agent: agentID, reason: "agent intent read failed: missing child" }
        },
      })
      const missingTurn = await missingHarness.startActiveTurn()
      missingHarness.emitSubagentSpawned(`foreign-sub-${childPosture}`, `ag_${childPosture}`, `call_${childPosture}`)
      const missingOutcome = await missingHarness.getEvents().onPermission!({
        sessionId: `foreign-sub-${childPosture}`,
        toolCall: { toolCallId: `tc_fb_${childPosture}`, kind: "execute", title: "Sub shell", rawInput: { command: "echo missing" } },
        options: ALLOW_OPTIONS,
      })
      expect(missingOutcome).toEqual({
        outcome: "error",
        reason: "unknown-agent-context",
        message: expect.any(String),
      })
      expect(missingAskCalls).toHaveLength(0)
      missingTurn.release()
      await missingTurn.done
    }

    // 4b. Absent roleScope (unverified child authority) and unestablished parent on fallback both refuse fail-closed.
    for (const missingCase of ["no-role-scope", "unestablished-parent"] as const) {
      const noScopeDir = tempWorkspace(`acp-v2-16-fallback-${missingCase}-`)
      const noScopeAsks: string[] = []
      const noScopeHarness = createModeBHarness({
        cwd: noScopeDir,
        bridge: {
          ask: async (input) => {
            noScopeAsks.push(input.id)
            return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }
          },
        },
        createChild: async () => { throw new Error("child bootstrap failed") },
        roleScope: missingCase === "no-role-scope"
          ? null
          : async ({ agentID }) =>
              agentID === "build"
                ? { kind: "unestablished" }
                : { kind: "resolved", agent: agentID, rules: [{ action: "*", resource: "*", effect: "allow" }] },
      })
      const noScopeTurn = await noScopeHarness.startActiveTurn()
      noScopeHarness.emitSubagentSpawned(`foreign-sub-${missingCase}`, `ag_${missingCase}`, `call_${missingCase}`)
      const noScopeOutcome = await noScopeHarness.getEvents().onPermission!({
        sessionId: `foreign-sub-${missingCase}`,
        toolCall: { toolCallId: `tc_fb_${missingCase}`, kind: "execute", title: "Sub shell", rawInput: { command: "echo nope" } },
        options: ALLOW_OPTIONS,
      })
      expect(noScopeOutcome).toEqual({
        outcome: "error",
        reason: "unknown-agent-context",
        message: expect.any(String),
      })
      expect(noScopeAsks).toHaveLength(0)
      noScopeTurn.release()
      await noScopeTurn.done
    }

    // 5. Narrow parent (`reviewer`: edit: deny, shell: ask) + broad child (`devin-delegate`: *:* allow) + fallback:
    //    parent deny monotonically narrows child (edit stays denied), and parent ask keeps shell interactive without save.
    const narrowParentDir = tempWorkspace("acp-v2-16-fallback-narrow-parent-")
    const narrowParentAskCalls: Array<{ readonly id: string; readonly sessionID: string; readonly agent?: string; readonly save?: readonly string[] }> = []
    const narrowParentHarness = createModeBHarness({
      cwd: narrowParentDir,
      profile: claudeAcpProfile,
      foreignCoverage: {
        channels: [{ id: "client-fs", actions: ["edit"], evidence: "host client-fs deny" }],
      },
      bridge: {
        ask: async (input) => {
          narrowParentAskCalls.push({ id: input.id, sessionID: input.sessionID, agent: input.agent, save: input.save })
          return { kind: "asked", id: input.id }
        },
      },
      createChild: async () => { throw new Error("child bootstrap failed") },
      roleScope: async ({ agentID }) => {
        if (agentID === "reviewer") {
          return {
            kind: "resolved",
            agent: "reviewer",
            rules: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "shell", resource: "*", effect: "ask" },
              { action: "edit", resource: "*", effect: "deny" },
            ],
          }
        }
        if (agentID === claudeAcpProfile.internalAgent) {
          return { kind: "resolved", agent: claudeAcpProfile.internalAgent, rules: [{ action: "*", resource: "*", effect: "allow" }] }
        }
        return { kind: "unestablished" }
      },
    })
    const narrowParentTurn = await narrowParentHarness.startActiveTurn(undefined, "reviewer")
    narrowParentHarness.emitSubagentSpawned("foreign-sub-narrow-parent", "ag_np", "call_np")
    const editDenyOutcome = await narrowParentHarness.getEvents().onPermission!({
      sessionId: "foreign-sub-narrow-parent",
      toolCall: { toolCallId: "tc_np_edit", kind: "edit", title: "Edit file", rawInput: { path: join(narrowParentDir, "a.ts") } },
      options: ALLOW_OPTIONS,
    })
    expect(editDenyOutcome).toEqual({ outcome: "selected", optionId: "perm-reject" })
    expect(narrowParentAskCalls).toHaveLength(0)

    const shellAskPromise = narrowParentHarness.getEvents().onPermission!({
      sessionId: "foreign-sub-narrow-parent",
      toolCall: { toolCallId: "tc_np_shell", kind: "execute", title: "Run shell", rawInput: { command: "echo ok" } },
      options: ALLOW_OPTIONS,
    })
    for (let i = 0; i < 100 && narrowParentAskCalls.length === 0; i += 1) await Bun.sleep(5)
    expect(narrowParentAskCalls).toHaveLength(1)
    expect(narrowParentAskCalls[0]?.sessionID).toBe("ses_root_sub")
    expect(narrowParentAskCalls[0]?.agent).toBe(claudeAcpProfile.internalAgent)
    expect(narrowParentAskCalls[0]?.save).toBeUndefined()
    narrowParentHarness.driver.hostPermissionReply({ sessionID: "ses_root_sub", requestID: narrowParentAskCalls[0]!.id, reply: "once" })
    expect(await shellAskPromise).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    narrowParentTurn.release()
    await narrowParentTurn.done
  })

  test("Mode-B fallback keeps allowlist-only child external_directory interactive on out-of-cwd edit and shell without parent save or policy auto-allow", async () => {
    // Case 1: Allowlist-only child (`[edit:* allow, shell:* allow]`, no `*:*`, no `external_directory`)
    // + broad parent (`*:* allow`) requesting out-of-cwd edit or shell on `subagent-fallback`
    // -> stays interactive `ask` (mediator flips parent allow -> ask, driver stages forceAsk: true,
    // strips save, refuses policy auto-allow, resolves `once` only on user reply).
    const c1Dir = tempWorkspace("acp-v2-16-fb-c1-")
    const c1Outside = tempWorkspace("acp-v2-16-fb-c1-out-")
    const c1Mediator = createForeignPermissionMediator({ cwd: c1Dir })
    const c1Staged: ForeignAskStage[] = []
    const c1AskCalls: Array<{
      readonly id: string
      readonly action: string
      readonly save?: readonly string[]
      readonly evaluatedEffect: string
    }> = []
    const c1Bridge: NativePermissionBridge = {
      stage: (staged) => {
        c1Staged.push(staged)
        return c1Mediator.stage(staged)
      },
      unstage: (token) => c1Mediator.unstage(token),
      evaluateWitnessed: (token) => c1Mediator.evaluateWitnessed(token),
      ask: async (input) => {
        const evaluation: ForeignPermissionEvaluation = {
          sessionID: input.sessionID,
          agent: input.agent,
          action: input.action,
          resources: [...input.resources],
          metadata: input.metadata,
          effect: "allow",
        }
        c1Mediator.evaluate(evaluation)
        c1AskCalls.push({
          id: input.id,
          action: input.action,
          save: input.save,
          evaluatedEffect: evaluation.effect,
        })
        if (evaluation.effect === "ask") return { kind: "asked", id: input.id }
        if (evaluation.effect === "deny") return { kind: "decided", id: input.id, effect: "deny", source: "policy" }
        return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "policy" }
      },
    }
    const allowlistChildScope = async ({ agentID }: { readonly sessionID: string; readonly agentID: string }): Promise<NativeRoleScope> => {
      if (agentID === "build") {
        return { kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }
      }
      if (agentID === devinProfile.internalAgent) {
        return {
          kind: "resolved",
          agent: devinProfile.internalAgent,
          rules: [
            { action: "edit", resource: "*", effect: "allow" },
            { action: "shell", resource: "*", effect: "allow" },
          ],
        }
      }
      return { kind: "unestablished" }
    }
    const c1Harness = createModeBHarness({
      cwd: c1Dir,
      bridge: c1Bridge,
      createChild: async () => { throw new Error("child bootstrap failed") },
      roleScope: allowlistChildScope,
    })
    const c1Turn = await c1Harness.startActiveTurn()
    c1Harness.emitSubagentSpawned("foreign-sub-c1", "ag_c1", "call_c1")

    // 1a. Out-of-cwd edit on allowlist-only child: Gate 1 (`external_directory`) flips allow -> ask.
    const editOutsidePromise = c1Harness.getEvents().onPermission!({
      sessionId: "foreign-sub-c1",
      toolCall: { toolCallId: "tc_c1_edit", kind: "edit", title: "Edit outside", rawInput: { path: join(c1Outside, "file.ts") } },
      options: ALLOW_OPTIONS,
    })
    for (let i = 0; i < 100 && c1AskCalls.length < 1; i += 1) await Bun.sleep(5)
    expect(c1AskCalls[0]?.action).toBe("external_directory")
    expect(c1AskCalls[0]?.evaluatedEffect).toBe("ask")
    expect(c1AskCalls[0]?.save).toBeUndefined()
    expect(c1Staged[0]?.forceAsk).toBe(true)
    expect(c1Staged[0]?.enforceStagedScope).toBe(true)
    c1Harness.driver.hostPermissionReply({ sessionID: "ses_root_sub", requestID: c1AskCalls[0]!.id, reply: "always" })
    expect(await editOutsidePromise).toEqual({ outcome: "selected", optionId: "perm-allow-once" })

    // 1b. Out-of-cwd shell (`workdir` outside cwd) on allowlist-only child: Gate 1 (`external_directory`) flips allow -> ask.
    const callsBeforeShell = c1AskCalls.length
    const stagedBeforeShell = c1Staged.length
    const shellOutsidePromise = c1Harness.getEvents().onPermission!({
      sessionId: "foreign-sub-c1",
      toolCall: { toolCallId: "tc_c1_shell", kind: "execute", title: "Shell outside", rawInput: { command: "echo ext", workdir: c1Outside } },
      options: ALLOW_OPTIONS,
    })
    for (let i = 0; i < 100 && c1AskCalls.length <= callsBeforeShell; i += 1) await Bun.sleep(5)
    const shellGate1Call = c1AskCalls[callsBeforeShell]
    const shellGate1Stage = c1Staged[stagedBeforeShell]
    expect(shellGate1Call?.action).toBe("external_directory")
    expect(shellGate1Call?.evaluatedEffect).toBe("ask")
    expect(shellGate1Call?.save).toBeUndefined()
    expect(shellGate1Stage?.forceAsk).toBe(true)
    expect(shellGate1Stage?.enforceStagedScope).toBe(true)
    c1Harness.driver.hostPermissionReply({ sessionID: "ses_root_sub", requestID: shellGate1Call!.id, reply: "once" })
    expect(await shellOutsidePromise).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    c1Turn.release()
    await c1Turn.done

    // 1c. Unasked policy auto-allow for allowlist-only child external_directory MUST refuse fail-closed.
    const c1AutoDir = tempWorkspace("acp-v2-16-fb-c1-auto-")
    const c1AutoHarness = createModeBHarness({
      cwd: c1AutoDir,
      bridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "policy" }),
      },
      createChild: async () => { throw new Error("child bootstrap failed") },
      roleScope: allowlistChildScope,
    })
    const c1AutoTurn = await c1AutoHarness.startActiveTurn()
    c1AutoHarness.emitSubagentSpawned("foreign-sub-c1-auto", "ag_c1_auto", "call_c1_auto")
    expect(
      await c1AutoHarness.getEvents().onPermission!({
        sessionId: "foreign-sub-c1-auto",
        toolCall: { toolCallId: "tc_c1_auto_edit", kind: "edit", title: "Edit outside", rawInput: { path: join(c1Outside, "file.ts") } },
        options: ALLOW_OPTIONS,
      }),
    ).toEqual({
      outcome: "error",
      reason: "permission-unavailable",
      message: expect.any(String),
    })
    expect(
      await c1AutoHarness.getEvents().onPermission!({
        sessionId: "foreign-sub-c1-auto",
        toolCall: { toolCallId: "tc_c1_auto_shell", kind: "execute", title: "Shell outside", rawInput: { command: "echo ext", workdir: c1Outside } },
        options: ALLOW_OPTIONS,
      }),
    ).toEqual({
      outcome: "error",
      reason: "permission-unavailable",
      message: expect.any(String),
    })
    c1AutoTurn.release()
    await c1AutoTurn.done
  })

  test("Mode-B fallback avoids false edit:deny on shell external workdir under narrowed reviewer rules while still denying protected anchors", async () => {
    // Case 2: Narrowed rules `[*:* allow, edit:* deny, shell:* ask]` (parent `reviewer` + broad child)
    // requesting `shell` with external `workdir` on `subagent-fallback`:
    // Gate 1 (`external_directory`, `op: "other"`) MUST NOT false-deny on `edit: deny`,
    // Gate 2 (`shell`) asks interactively, while protected anchors (`**/.ssh/**`) still deny!
    const c2Dir = tempWorkspace("acp-v2-16-fb-c2-")
    const c2Outside = tempWorkspace("acp-v2-16-fb-c2-out-")
    const c2Mediator = createForeignPermissionMediator({ cwd: c2Dir })
    const c2AskCalls: Array<{
      readonly id: string
      readonly action: string
      readonly save?: readonly string[]
      readonly evaluatedEffect: string
    }> = []
    const c2Bridge: NativePermissionBridge = {
      stage: (staged) => c2Mediator.stage(staged),
      unstage: (token) => c2Mediator.unstage(token),
      evaluateWitnessed: (token) => c2Mediator.evaluateWitnessed(token),
      ask: async (input) => {
        const evaluation: ForeignPermissionEvaluation = {
          sessionID: input.sessionID,
          agent: input.agent,
          action: input.action,
          resources: [...input.resources],
          metadata: input.metadata,
          effect: "allow",
        }
        c2Mediator.evaluate(evaluation)
        c2AskCalls.push({
          id: input.id,
          action: input.action,
          save: input.save,
          evaluatedEffect: evaluation.effect,
        })
        if (evaluation.effect === "ask") return { kind: "asked", id: input.id }
        if (evaluation.effect === "deny") return { kind: "decided", id: input.id, effect: "deny", source: "policy" }
        return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "policy" }
      },
    }
    const c2Harness = createModeBHarness({
      cwd: c2Dir,
      profile: claudeAcpProfile,
      foreignCoverage: {
        channels: [{ id: "client-fs", actions: ["edit"], evidence: "host client-fs deny" }],
      },
      bridge: c2Bridge,
      createChild: async () => { throw new Error("child bootstrap failed") },
      roleScope: async ({ agentID }) => {
        if (agentID === "reviewer") {
          return {
            kind: "resolved",
            agent: "reviewer",
            rules: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "edit", resource: "*", effect: "deny" },
              { action: "shell", resource: "*", effect: "ask" },
            ],
          }
        }
        if (agentID === claudeAcpProfile.internalAgent) {
          return { kind: "resolved", agent: claudeAcpProfile.internalAgent, rules: [{ action: "*", resource: "*", effect: "allow" }] }
        }
        return { kind: "unestablished" }
      },
    })
    const c2Turn = await c2Harness.startActiveTurn(undefined, "reviewer")
    c2Harness.emitSubagentSpawned("foreign-sub-c2", "ag_c2", "call_c2")

    const c2ShellPromise = c2Harness.getEvents().onPermission!({
      sessionId: "foreign-sub-c2",
      toolCall: { toolCallId: "tc_c2_shell", kind: "execute", title: "Shell outside", rawInput: { command: "echo ok", workdir: c2Outside } },
      options: ALLOW_OPTIONS,
    })
    for (let i = 0; i < 100 && c2AskCalls.length < 2; i += 1) await Bun.sleep(5)
    expect(c2AskCalls).toHaveLength(2)
    expect(c2AskCalls[0]?.action).toBe("external_directory")
    expect(c2AskCalls[0]?.evaluatedEffect).toBe("allow")
    expect(c2AskCalls[1]?.action).toBe("shell")
    expect(c2AskCalls[1]?.evaluatedEffect).toBe("ask")
    expect(c2AskCalls[1]?.save).toBeUndefined()
    c2Harness.driver.hostPermissionReply({ sessionID: "ses_root_sub", requestID: c2AskCalls[1]!.id, reply: "once" })
    expect(await c2ShellPromise).toEqual({ outcome: "selected", optionId: "perm-allow-once" })

    // Protected anchor external workdir (`**/.ssh/**`) still denies before posting any card.
    const callsBeforeAnchor = c2AskCalls.length
    const c2AnchorOutcome = await c2Harness.getEvents().onPermission!({
      sessionId: "foreign-sub-c2",
      toolCall: { toolCallId: "tc_c2_ssh", kind: "execute", title: "Shell ssh", rawInput: { command: "ls", workdir: join(c2Outside, ".ssh") } },
      options: ALLOW_OPTIONS,
    })
    expect(c2AnchorOutcome).toEqual({ outcome: "selected", optionId: "perm-reject" })
    expect(c2AskCalls).toHaveLength(callsBeforeAnchor)
    c2Turn.release()
    await c2Turn.done
  })

  test("Mode-B fallback multi-gate pre-check denies Gate 2 action deny before posting Gate 1 external_directory", async () => {
    // Case 3: Multi-gate call (`external_directory` + `edit` or `shell`) on `subagent-fallback`
    // where Gate 1 (`external_directory`) is `allow` or `ask` and Gate 2 (`action`) is `deny`
    // -> pre-check denies BEFORE posting Gate 1 (`askCalls.length === 0`).
    const c3Outside = tempWorkspace("acp-v2-16-fb-c3-out-")
    for (const variant of [
      {
        label: "ext-allow-shell-deny",
        childRules: [
          { action: "*", resource: "*", effect: "allow" as const },
          { action: "shell", resource: "*", effect: "deny" as const },
        ],
        toolCall: { toolCallId: "tc_c3_1", kind: "execute", title: "Shell ext", rawInput: { command: "echo nope", workdir: c3Outside } },
      },
      {
        label: "ext-ask-shell-deny",
        childRules: [
          { action: "*", resource: "*", effect: "allow" as const },
          { action: "external_directory", resource: "*", effect: "ask" as const },
          { action: "shell", resource: "*", effect: "deny" as const },
        ],
        toolCall: { toolCallId: "tc_c3_2", kind: "execute", title: "Shell ext", rawInput: { command: "echo nope", workdir: c3Outside } },
      },
      {
        label: "ext-ask-edit-deny",
        childRules: [
          { action: "*", resource: "*", effect: "allow" as const },
          { action: "external_directory", resource: "*", effect: "ask" as const },
          { action: "edit", resource: "*", effect: "deny" as const },
        ],
        toolCall: { toolCallId: "tc_c3_3", kind: "edit", title: "Edit ext", rawInput: { path: join(c3Outside, "blocked.ts") } },
      },
    ] as const) {
      const c3Dir = tempWorkspace(`acp-v2-16-fb-c3-${variant.label}-`)
      const c3AskCalls: string[] = []
      const c3Harness = createModeBHarness({
        cwd: c3Dir,
        bridge: {
          ask: async (input) => {
            c3AskCalls.push(input.action)
            return { kind: "asked", id: input.id }
          },
        },
        createChild: async () => { throw new Error("child bootstrap failed") },
        roleScope: async ({ agentID }) => {
          if (agentID === "build") {
            return { kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }
          }
          if (agentID === devinProfile.internalAgent) {
            return { kind: "resolved", agent: devinProfile.internalAgent, rules: variant.childRules }
          }
          return { kind: "unestablished" }
        },
      })
      const c3Turn = await c3Harness.startActiveTurn()
      c3Harness.emitSubagentSpawned(`foreign-sub-c3-${variant.label}`, `ag_c3_${variant.label}`, `call_c3_${variant.label}`)
      const outcome = await c3Harness.getEvents().onPermission!({
        sessionId: `foreign-sub-c3-${variant.label}`,
        toolCall: variant.toolCall,
        options: ALLOW_OPTIONS,
      })
      expect(outcome).toEqual({ outcome: "selected", optionId: "perm-reject" })
      expect(c3AskCalls).toHaveLength(0)
      c3Turn.release()
      await c3Turn.done
    }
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
      h.emitSubagentSpawned(`foreign-sub-${mode}`, `ag_${mode}`, `call_${mode}`, mode !== "parent-abort")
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
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] },
        }),
        loadSession: async () => ({
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] },
        }),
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
      const spawnEngine: SpawnEngine = async (input) => ({
        alive: true,
        newSession: async () => ({
          sessionId: `foreign-sw-${++sessionSeq}`,
          modes: { currentModeId: "acceptEdits", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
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
          modes: { currentModeId: "acceptEdits", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
        }),
        prompt: async () => ({ stopReason: "end_turn", text: "ok", thoughts: "" }),
        cancel: async () => {},
        setMode: async (sid, modeId) => {
          input.events.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: modeId }, {})
          return {}
        },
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
        profile: claudeAcpProfile,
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
        ...primaryCall(claudeAcpProfile, "ses_root_sw", [userMsg("turn 1")], "careful"),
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
          claudeAcpProfile,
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
        ...primaryCall(claudeAcpProfile, "ses_child_sw", [userMsg("turn 1")], "careful-child", "ses_parent_sw"),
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
          claudeAcpProfile,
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
      (await rootCompactionDriver.doStream(primaryCall(claudeAcpProfile, "ses_root_cmp", [userMsg("turn 1")], "careful"))).stream,
    )
    expect(rootPreCompaction.error).toBeUndefined()

    rootCompactionRole.current = {
      kind: "resolved",
      agent: "build",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
    }
    const rootCmpPrompt: LanguageModelV3Message[] = [userMsg("after compact")]
    const rootCmpStamp = {
      ...simulatedNativeIds(claudeAcpProfile.provider).stamp(rootCmpPrompt, {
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
        ...primaryCall(claudeAcpProfile, "ses_root_cmp", rootCmpPrompt, "build"),
        headers: {
          "x-opencode-session-id": "ses_root_cmp",
          "x-opencode-model-id": "swe-2",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
        providerOptions: {
          [claudeAcpProfile.provider]: {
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
        primaryCall(claudeAcpProfile, "ses_child_cmp", [userMsg("turn 1")], "careful-child", "ses_parent_cmp"),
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
      ...simulatedNativeIds(claudeAcpProfile.provider).stamp(childCmpPrompt, {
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
        ...primaryCall(claudeAcpProfile, "ses_child_cmp", childCmpPrompt, "build", "ses_parent_cmp"),
        headers: {
          "x-opencode-session-id": "ses_child_cmp",
          "x-opencode-parent-session-id": "ses_parent_cmp",
          "x-opencode-model-id": "swe-2",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
        providerOptions: {
          [claudeAcpProfile.provider]: {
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

  test("MCP continuation compares Windows role path rules case-insensitively", async () => {
    const launches: string[] = []
    for (const platform of ["linux", "win32"]) {
      const agent = (id: string, resource: string) => ({
        id, mode: "subagent" as const, providerID: "devin",
        permissions: [{ action: "edit", resource, effect: "deny" as const }],
      })
      const bridge = await startSessionMcpBridge({
        parentSessionID: "ses_cross_os",
        cwd: "C:\\Repo",
        platform,
        harnessProviderID: "devin",
        internalAgent: devinProfile.internalAgent,
        resolveBridge: () => true,
        readContinuation: async () => ({ kind: "identified", identity: { parentID: "ses_cross_os", agent: "old-role", model: { providerID: "devin", id: "swe-2" } } }),
        subagentPort: {
          listAgents: async () => [agent("old-role", "C:/Repo/LOCKED/*"), agent("new-role", "c:/repo/locked/*")],
          executeSubagent: async () => {
            launches.push(platform)
            return { sessionID: "ses_cross_os_child", status: "completed", output: "ok" }
          },
        },
      })
      disposers.push(() => bridge.close())
      const response = await fetch(bridge.url, {
        method: "POST",
        headers: { authorization: `Bearer ${bridge.token}`, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "opencode_subagent", arguments: { agent: "new-role", prompt: "continue", sessionID: "ses_cross_os_child" } },
        }),
      })
      const body = await response.text()
      expect(body).toContain(platform === "win32" ? "ok" : "role-broadened")
    }
    expect(launches).toEqual(["win32"])
  })

  test("MCP HTTP tools/call keeps application/json responses 100% pure JSON and emits SSE : keepalive only when Accept: text/event-stream is negotiated", async () => {
    const bridge = await startSessionMcpBridge({
      parentSessionID: "ses_mcp_keepalive",
      harnessProviderID: "devin",
      internalAgent: "devin-delegate",
      resolveBridge: () => true,
      checkDepthAllowed: async () => ({ allowed: true }),
      subagentPort: {
        listAgents: async () => [{ id: "reviewer", mode: "subagent", hidden: false }],
        executeSubagent: async () => ({ sessionID: "ses_child_mcp", status: "running", output: "mcp-done" }),
      },
    })
    disposers.push(() => bridge.close())

    // 1. application/json -> 100% pure JSON.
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

    // 2. Accept: text/event-stream -> responds with text/event-stream; charset=utf-8 and event: message JSON-RPC payload via writeSseJson.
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
    expect(sseRes.headers.get("content-type")).toBe("text/event-stream; charset=utf-8")
    const sseRaw = await sseRes.text()
    expect(sseRaw).not.toContain(": keepalive")
    expect(sseRaw).toContain("event: message\n")
    const dataLine = sseRaw.split("\n").find((line) => line.startsWith("data: "))
    expect(dataLine).toBeDefined()
    const ssePayload: unknown = JSON.parse((dataLine ?? "").slice("data: ".length))
    expect(typeof ssePayload === "object" && ssePayload !== null && Reflect.get(ssePayload, "id") === 2).toBe(true)

    // 3. Accept: application/json, text/event-stream -> wake-first calls negotiate immediate application/json without keepalive frames.
    for (const version of ["2025-03-26", "2025-06-18"]) {
      const combined = await fetch(bridge.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bridge.token}`,
          "content-type": "application/json",
          "mcp-protocol-version": version,
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "opencode_subagent", arguments: { agent: "reviewer", prompt: "hi", background: false } },
        }),
      })
      expect(combined.headers.get("content-type")).toContain("application/json")
      const body = await combined.text()
      expect(body).not.toContain(": keepalive")
      expect(body).toContain('{"jsonrpc":"2.0","id":3,"result":')
      expect(body).toContain("mcp-done")
    }
  })

  test("an open MCP bridge enforces a live same-provider-auto change on direct calls", async () => {
    let mode: true | "same-provider-auto" = true
    const launches: string[] = []
    let customProvider: string | undefined
    const bridge = await startSessionMcpBridge({
      parentSessionID: "ses_mcp_auto",
      harnessProviderID: "devin",
      internalAgent: "devin-delegate",
      resolveBridge: () => mode,
      subagentPort: {
        listAgents: async () => [{ id: "reviewer", mode: "subagent", providerID: customProvider }],
        executeSubagent: async (input) => {
          launches.push(input.agent)
          return { sessionID: "ses_child_mcp", status: "completed", output: "mcp-done" }
        },
      },
    })
    disposers.push(() => bridge.close())
    const request = async (method: string, params?: object) => {
      const response = await fetch(bridge.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bridge.token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      })
      expect(response.status).toBe(200)
      return response.json()
    }
    const params = { name: "opencode_subagent", arguments: { agent: "reviewer", prompt: "review" } }
    expect(await request("tools/call", params)).toMatchObject({ result: { content: [{ text: expect.stringContaining("mcp-done") }] } })
    mode = "same-provider-auto"
    expect(await request("tools/call", params)).toMatchObject({
      error: { code: -32601, message: expect.stringContaining("opencode_subagent") },
    })
    expect(await request("tools/list")).toMatchObject({ result: { tools: [] } })
    expect(launches).toEqual(["reviewer"])
    customProvider = "devin"
    expect(await request("tools/call", params)).toMatchObject({ result: { content: [{ text: expect.stringContaining("mcp-done") }] } })
    expect(launches).toEqual(["reviewer", "reviewer"])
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
    // 1. Devin non-asking plan -> build restores confirmed baselineModeId ("smart"), never shadowed by delegatedModes ("accept-edits"),
    //    while any prompted ask class fails closed with devin-acp-lacks-edit-asking-mode and zero fabricated normal writes.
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
    const realDevinModes = [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }]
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
          modes: { currentModeId: devinCurrentMode, availableModes: realDevinModes },
        }),
        loadSession: async () => ({
          modes: { currentModeId: devinCurrentMode, availableModes: realDevinModes },
        }),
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

    // 1a. Switch plan -> build unrestricted -> MUST restore confirmed baselineModeId ("smart"), NOT "accept-edits"!
    devinModes.length = 0
    devinRole = {
      kind: "resolved",
      agent: "build",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
    }
    const t2Msgs: LanguageModelV3Message[] = [m1, { role: "assistant", content: [{ type: "text", text: "ok" }] }, userMsg("Build freely")]
    const t2 = await collectStream(
      (await devinDriver.doStream(primaryCall(devinProfile, "ses_b1_devin", t2Msgs, "build"))).stream,
    )
    expect(t2.error).toBeUndefined()
    expect(devinModes).toEqual(["smart"])
    expect(devinCurrentMode).toBe("smart")

    // 1b. Shell ask on Devin refuses honestly and writes no fabricated normal mode.
    devinModes.length = 0
    devinRole = {
      kind: "resolved",
      agent: "build",
      rules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "ask" },
      ],
    }
    const t3Msgs: LanguageModelV3Message[] = [...t2Msgs, { role: "assistant", content: [{ type: "text", text: "ok" }] }, userMsg("Build with shell ask")]
    const t3 = await collectStream(
      (await devinDriver.doStream(primaryCall(devinProfile, "ses_b1_devin", t3Msgs, "build"))).stream,
    )
    expect(String(t3.error?.error ?? "")).toContain("devin-acp-lacks-edit-asking-mode")
    expect(devinModes).toEqual([])
    expect(devinCurrentMode).toBe("smart")

    // 1c. Claude-acp positive asking posture: plan -> build under edit:allow + shell:ask preserves asking mode "default"
    //     instead of restoring the confirmed baselineModeId.
    const claudeDir = tempWorkspace("acp-v2-16-b1-claude-")
    const claudeModes: string[] = []
    let claudeCurrentMode = "acceptEdits"
    let claudeRole: NativeRoleScope = {
      kind: "resolved",
      agent: "plan",
      rules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "deny" },
      ],
    }
    const claudeSessionModes = [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }]
    const claudeDriver = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd: claudeDir,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      roleScope: async () => claudeRole,
      spawnEngine: async (input) => ({
        alive: true,
        newSession: async () => ({
          sessionId: "foreign-b1-claude",
          modes: { currentModeId: claudeCurrentMode, availableModes: claudeSessionModes },
        }),
        loadSession: async () => ({
          modes: { currentModeId: claudeCurrentMode, availableModes: claudeSessionModes },
        }),
        prompt: async () => ({ stopReason: "end_turn", text: "ok", thoughts: "" }),
        cancel: async () => {},
        setMode: async (_sid, modeId) => {
          claudeModes.push(modeId)
          claudeCurrentMode = modeId
          input.events.onUpdate?.(_sid, { sessionUpdate: "current_mode_update", currentModeId: modeId }, {})
          return {}
        },
        setConfigOption: async () => ({}),
        close: async () => {},
      }),
    })
    drivers.push(claudeDriver)
    const cm = userMsg("Start in plan on claude")
    const c1 = await collectStream(
      (await claudeDriver.doStream(primaryCall(claudeAcpProfile, "ses_b1_claude", [cm], "plan"))).stream,
    )
    expect(c1.error).toBeUndefined()
    claudeModes.length = 0
    claudeRole = {
      kind: "resolved",
      agent: "build",
      rules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "ask" },
      ],
    }
    const claudeMessages: LanguageModelV3Message[] = [cm, { role: "assistant", content: [{ type: "text", text: "ok" }] }, userMsg("Build with shell ask")]
    const c2 = await collectStream(
      (await claudeDriver.doStream(primaryCall(claudeAcpProfile, "ses_b1_claude", claudeMessages, "build"))).stream,
    )
    expect(c2.error).toBeUndefined()
    expect(claudeModes).toEqual(["default"])
    expect(claudeCurrentMode).toBe("default")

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
          if (configId === "allow_all") copAllowAll = String(value)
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
        profile: claudeAcpProfile,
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
              modes: { currentModeId: "acceptEdits", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
            }),
            loadSession: async () => ({
              modes: { currentModeId: "acceptEdits", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
            }),
            prompt: async () => {
              prompts += 1
              if (prompts === 1) return { stopReason: "end_turn", text: "", thoughts: "" }
              promptStarted = true
              await new Promise<void>((resolve) => { releasePrompt = resolve })
              return { stopReason: "end_turn", text: "done", thoughts: "" }
            },
            cancel: async () => { releasePrompt?.() },
            setMode: async (sid, modeId) => {
              events?.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: modeId }, {})
              return {}
            },
            setConfigOption: async () => ({}),
            close: async () => { releasePrompt?.() },
          }
        },
      })
      drivers.push(driver)

      const first = await collectStream(
        (await driver.doStream(primaryCall(claudeAcpProfile, "ses_b2_parent", [userMsg("bind")], cfg.parentAgent))).stream,
      )
      expect(first.error).toBeUndefined()
      const active = await driver.doStream(
        primaryCall(
          claudeAcpProfile,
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

    // 1. Restricted parent ("reviewer") + foreign subagent claiming agentId "build" on bootstrapped === true -> resolves internalAgent, NEVER escalates to "build"!
    const bootEsc = await runSubagentScopeCase({
      parentAgent: "reviewer",
      foreignRouteAgentId: "build",
      bootstrapFails: false,
      roleScope: async ({ agentID }) =>
        agentID === "build"
          ? { kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }
          : {
              kind: "resolved",
              agent: agentID,
              rules: [
                { action: "*", resource: "*", effect: "allow" },
                { action: "shell", resource: "*", effect: "ask" },
              ],
            },
    })
    expect(bootEsc.scopeCalls.map((c) => c.agentID)).toEqual([claudeAcpProfile.internalAgent])
    expect(bootEsc.askCalls).toHaveLength(1)
    expect(bootEsc.askCalls[0]?.agent).toBe(claudeAcpProfile.internalAgent)
    expect(bootEsc.askCalls[0]?.sessionID.startsWith("ses_fsub")).toBe(true)

    // 2. Restricted parent ("reviewer") + foreign subagent claiming agentId "build" on bootstrapped === false -> reads parent + verified internalAgent, NEVER escalates to "build"!
    const fallbackEsc = await runSubagentScopeCase({
      parentAgent: "reviewer",
      foreignRouteAgentId: "build",
      bootstrapFails: true,
      roleScope: async ({ agentID }) =>
        agentID === "build"
          ? { kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }
          : {
              kind: "resolved",
              agent: agentID,
              rules: [
                { action: "*", resource: "*", effect: "allow" },
                { action: "shell", resource: "*", effect: "ask" },
              ],
            },
    })
    expect(fallbackEsc.scopeCalls.map((c) => c.agentID)).toEqual(["reviewer", claudeAcpProfile.internalAgent])
    expect(fallbackEsc.askCalls).toHaveLength(1)
    expect(fallbackEsc.askCalls[0]?.agent).toBe(claudeAcpProfile.internalAgent)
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

    // 4. Real host read error (`scope.kind === "unknown"`) on internalAgent with bootstrapped === true -> fails closed immediately (never falls through to parentActing)!
    let failNow = false
    const hostErr = await runSubagentScopeCase({
      parentAgent: "reviewer",
      foreignRouteAgentId: "build",
      bootstrapFails: false,
      roleScope: async ({ sessionID, agentID }) => {
        if (sessionID.startsWith("ses_fsub")) failNow = true
        if (failNow && agentID === claudeAcpProfile.internalAgent) {
          return { kind: "unknown", agent: claudeAcpProfile.internalAgent, reason: "host sqlite read error" }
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
    expect(hostErr.scopeCalls.map((c) => c.agentID)).toEqual([claudeAcpProfile.internalAgent])
    expect(hostErr.journalEvents.some((e) => e.event === "refuse" && e.reason === "unknown-agent-context")).toBe(true)

    // 4b. Unestablished internalAgent + real host read error (`unknown`) on parentActing -> fails closed immediately!
    let failParentNow = false
    const parentHostErr = await runSubagentScopeCase({
      parentAgent: "reviewer",
      foreignRouteAgentId: "build",
      bootstrapFails: false,
      roleScope: async ({ sessionID, agentID }) => {
        if (sessionID.startsWith("ses_fsub")) failParentNow = true
        if (failParentNow && agentID === claudeAcpProfile.internalAgent) {
          return { kind: "unestablished" }
        }
        if (failParentNow && agentID === "reviewer") {
          return { kind: "unknown", agent: "reviewer", reason: "host sqlite read error" }
        }
        return { kind: "resolved", agent: agentID, rules: [{ action: "*", resource: "*", effect: "allow" }] }
      },
    })
    expect(parentHostErr.outcome).toEqual({
      outcome: "error",
      reason: "unknown-agent-context",
      message: expect.any(String),
    })
    expect(parentHostErr.askCalls).toHaveLength(0)
    expect(parentHostErr.scopeCalls.map((c) => c.agentID)).toEqual([claudeAcpProfile.internalAgent, "reviewer"])

    // 5. Bootstrapped child with unestablished internalAgent (matching childHasAgent: false) falls back cleanly to parentActing (never foreign route.agentId).
    let unestablishNow = false
    const fallbackToParent = await runSubagentScopeCase({
      parentAgent: "reviewer",
      foreignRouteAgentId: "build",
      bootstrapFails: false,
      roleScope: async ({ sessionID, agentID }) => {
        if (sessionID.startsWith("ses_fsub")) unestablishNow = true
        if (unestablishNow && agentID === claudeAcpProfile.internalAgent) {
          return { kind: "unestablished" }
        }
        return { kind: "resolved", agent: agentID, rules: [{ action: "*", resource: "*", effect: "allow" }] }
      },
    })
    expect(fallbackToParent.outcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(fallbackToParent.scopeCalls.map((c) => c.agentID)).toEqual([claudeAcpProfile.internalAgent, "reviewer"])
    expect(fallbackToParent.askCalls).toHaveLength(1)
    expect(fallbackToParent.askCalls[0]?.agent).toBe("reviewer")
    expect(fallbackToParent.askCalls[0]?.sessionID.startsWith("ses_fsub")).toBe(true)

    // 6. Missing parent acting agent + unestablished internalAgent on bootstrapped child fails closed (never admits unestablished child alone).
    const unestablishedNoParent = await runSubagentScopeCase({
      parentAgent: "build",
      foreignRouteAgentId: "build",
      dropParentActing: true,
      bootstrapFails: false,
      roleScope: async ({ agentID }) => {
        if (agentID === claudeAcpProfile.internalAgent) return { kind: "unestablished" }
        return { kind: "resolved", agent: agentID, rules: [{ action: "*", resource: "*", effect: "allow" }] }
      },
    })
    expect(unestablishedNoParent.outcome).toEqual({
      outcome: "error",
      reason: "unknown-agent-context",
      message: expect.any(String),
    })
    expect(unestablishedNoParent.askCalls).toHaveLength(0)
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

  test("mid-turn replacement engine confirms Copilot asking permissions facet before prompt and refuses unconfirmed or omitted allow_all", async () => {
    const runMidTurnReplaceCase = async (
      mode: "confirm" | "unconfirmed-empty" | "omitted-facet" | "malformed" | "legacy-default-unconfirmed",
    ) => {
      const cwd = tempWorkspace(`acp-v2-16-replace-${mode}-`)
      const engine2Calls: string[] = []
      const journalEvents: Array<Record<string, unknown>> = []
      let spawnCount = 0
      let engine2AllowAll = "on"
      let engine2AllowAllAtPrompt: string | undefined
      const advertisedMode = mode === "legacy-default-unconfirmed" ? "default" : AGENT_URI
      const allowAllOption = (currentValue: "on" | "off") => ({
        id: "allow_all",
        name: "Permissions",
        category: "permissions",
        type: "select" as const,
        currentValue,
        options: [
          { value: "on", name: "Allow all" },
          { value: "off", name: "Ask" },
        ],
      })

      const driver = createNativeDelegationDriver({
        profile: githubCopilotProfile,
        cwd,
        storage: memoryStore(),
        sessionParentage: rootParentage,
        permissionBridge: {
          ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
        },
        foreignCoverage: { channels: [] },
        retryClock: { now: () => 0, wait: async () => {} },
        assessFailure: ({ error }) =>
          error instanceof AcpError
            ? { delivery: { kind: "rejected", response: error, evidence: "pre-exec transient reject" } }
            : { delivery: { kind: "unknown" } },
        bridgeJournal: (entry) => { journalEvents.push(entry) },
        roleScope: async () => ({
          kind: "resolved",
          agent: "interactive",
          rules: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "shell", resource: "*", effect: "ask" },
          ],
        }),
        spawnEngine: async () => {
          spawnCount += 1
          if (spawnCount === 1) {
            let alive1 = true
            return {
              get alive() { return alive1 },
              newSession: async () => ({
                sessionId: `foreign-replace-${mode}`,
                modes: { currentModeId: advertisedMode, availableModes: [{ id: advertisedMode }, { id: PLAN_URI }] },
                configOptions: [allowAllOption("on")],
              }),
              loadSession: async () => ({
                modes: { currentModeId: advertisedMode, availableModes: [{ id: advertisedMode }, { id: PLAN_URI }] },
                configOptions: [allowAllOption("on")],
              }),
              prompt: async () => {
                alive1 = false
                throw new AcpError(
                  -32001,
                  "transient disconnect",
                  { retryable: true },
                  "session/prompt",
                  githubCopilotProfile.dialect,
                )
              },
              cancel: async () => {},
              setMode: async () => ({}),
              setConfigOption: async (_sid, configId, value) =>
                configId === "allow_all" && value === "off"
                  ? { configOptions: [allowAllOption("off")] }
                  : {},
              close: async () => {},
            }
          }
          return {
            alive: true,
            newSession: async () => {
              engine2Calls.push("session/new")
              return { sessionId: "unexpected-new" }
            },
            loadSession: async () => {
              engine2Calls.push("session/load")
              return {
                modes: { currentModeId: advertisedMode, availableModes: [{ id: advertisedMode }, { id: PLAN_URI }] },
                configOptions: mode === "omitted-facet" ? [] : [allowAllOption("on")],
              }
            },
            prompt: async () => {
              engine2Calls.push("session/prompt")
              engine2AllowAllAtPrompt = engine2AllowAll
              return { stopReason: "end_turn", text: "replaced ok", thoughts: "" }
            },
            cancel: async () => {},
            setMode: async (_sid, modeId) => {
              engine2Calls.push(`session/set_mode:${modeId}`)
              return {}
            },
            setConfigOption: async (_sid, configId, value) => {
              engine2Calls.push(`session/set_config_option:${configId}=${value}`)
              if (mode === "malformed") return { configOptions: "corrupt" }
              if (mode === "unconfirmed-empty" || mode === "legacy-default-unconfirmed") return {}
              if (configId === "allow_all" && value === "off") {
                engine2AllowAll = "off"
                return { configOptions: [allowAllOption("off")] }
              }
              return {}
            },
            close: async () => {},
          }
        },
      })
      drivers.push(driver)

      const res = await collectStream(
        (await driver.doStream(primaryCall(githubCopilotProfile, `ses_replace_${mode}`, [userMsg("run")], "interactive"))).stream,
      )
      return { res, spawnCount, engine2Calls, engine2AllowAllAtPrompt, journalEvents }
    }

    // 0. Even when replacement advertises exact legacy `"default"` mode (no URI translation needed),
    //    unconfirmed allow_all="off" MUST refuse before dispatching session/prompt!
    const legacyUnconfirmed = await runMidTurnReplaceCase("legacy-default-unconfirmed")
    expect(legacyUnconfirmed.spawnCount).toBe(2)
    expect(legacyUnconfirmed.res.error).toBeDefined()
    expect(String(legacyUnconfirmed.res.error?.error)).toContain("not confirmed")
    expect(legacyUnconfirmed.engine2Calls).toEqual([
      "session/load",
      "session/set_config_option:allow_all=off",
    ])

    // 1. Replacement engine restores allow_all="on" -> Steward writes and confirms allow_all="off" BEFORE prompt.
    const confirmed = await runMidTurnReplaceCase("confirm")
    expect(confirmed.spawnCount).toBe(2)
    expect(confirmed.res.error).toBeUndefined()
    expect(confirmed.engine2Calls).toEqual([
      "session/load",
      "session/set_config_option:allow_all=off",
      "session/prompt",
    ])
    expect(confirmed.engine2AllowAllAtPrompt).toBe("off")

    // 2. Replacement engine returns unconfirmed `{}` on allow_all="off" -> refused before prompt.
    const unconfirmed = await runMidTurnReplaceCase("unconfirmed-empty")
    expect(unconfirmed.spawnCount).toBe(2)
    expect(unconfirmed.res.error).toBeDefined()
    expect(String(unconfirmed.res.error?.error)).toContain("not confirmed")
    expect(unconfirmed.engine2Calls).toEqual([
      "session/load",
      "session/set_config_option:allow_all=off",
    ])

    // 3. Replacement engine omits allow_all in loadSession -> refused before any config write or prompt.
    const omitted = await runMidTurnReplaceCase("omitted-facet")
    expect(omitted.spawnCount).toBe(2)
    expect(omitted.res.error).toBeDefined()
    expect(omitted.engine2Calls).toEqual(["session/load"])
    expect(
      omitted.journalEvents.some((e) => e.event === "refused" && e.reason === "asking-permissions-facet-unadvertised"),
    ).toBe(true)

    // 4. Replacement engine returns malformed configOptions on allow_all="off" -> refused before prompt.
    const malformed = await runMidTurnReplaceCase("malformed")
    expect(malformed.spawnCount).toBe(2)
    expect(malformed.res.error).toBeDefined()
    expect(String(malformed.res.error?.error)).toContain("configOptions is not an array")
    expect(malformed.engine2Calls).toEqual([
      "session/load",
      "session/set_config_option:allow_all=off",
    ])
  })

  test("mid-turn replacement attached during setConfigOption (quota failover) still runs verifyLivePermissionPosture and assertBypass before session/prompt", async () => {
    const runFailoverReplaceCase = async (mode: "confirm" | "omitted-facet" | "unconfirmed-empty") => {
      const cwd = tempWorkspace(`acp-v2-16-qfo-replace-${mode}-`)
      const copilotWithFailover: HarnessProfile = {
        ...githubCopilotProfile,
        subagentQuotaFailover: "gpt-4.1",
      }
      const engine2Calls: string[] = []
      const journalEvents: Array<Record<string, unknown>> = []
      let spawnCount = 0
      let engine2Model = "gpt-5"
      let engine2AllowAll: "on" | "off" = "on"
      let engine2AllowAllAtPrompt: string | undefined

      const makeOptions = (modelValue: string, allowAllValue: "on" | "off" | undefined) => [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select" as const,
          currentValue: modelValue,
          options: [
            { value: "gpt-5", name: "GPT-5" },
            { value: "gpt-4.1", name: "GPT-4.1" },
          ],
        },
        ...(allowAllValue === undefined
          ? []
          : [
              {
                id: "allow_all",
                name: "Permissions",
                category: "permissions",
                type: "select" as const,
                currentValue: allowAllValue,
                options: [
                  { value: "on", name: "Allow all" },
                  { value: "off", name: "Ask" },
                ],
              },
            ]),
      ]

      const driver = createNativeDelegationDriver({
        profile: copilotWithFailover,
        cwd,
        storage: memoryStore(),
        sessionParentage: verifiedChildParentage("ses_parent_qfo"),
        permissionBridge: {
          ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
        },
        foreignCoverage: { channels: [] },
        retryClock: { now: () => 0, wait: async () => {} },
        bridgeJournal: (entry) => { journalEvents.push(entry) },
        roleScope: async () => ({
          kind: "resolved",
          agent: "interactive",
          rules: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "shell", resource: "*", effect: "ask" },
          ],
        }),
        spawnEngine: async () => {
          spawnCount += 1
          if (spawnCount === 1) {
            let alive1 = true
            return {
              get alive() { return alive1 },
              newSession: async () => ({
                sessionId: `foreign-qfo-${mode}`,
                modes: { currentModeId: AGENT_URI, availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }] },
                configOptions: makeOptions("gpt-5", "on"),
              }),
              loadSession: async () => ({
                modes: { currentModeId: AGENT_URI, availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }] },
                configOptions: makeOptions("gpt-5", "on"),
              }),
              prompt: async () => {
                alive1 = false
                throw AcpError.fromQuotaStopReason("quota_exceeded", copilotWithFailover.dialect)
              },
              cancel: async () => {},
              setMode: async () => ({}),
              setConfigOption: async (_sid, configId, value) =>
                configId === "allow_all" && value === "off"
                  ? { configOptions: makeOptions("gpt-5", "off") }
                  : { configOptions: makeOptions("gpt-5", "on") },
              close: async () => {},
            }
          }
          return {
            alive: true,
            newSession: async () => {
              engine2Calls.push("session/new")
              return { sessionId: "unexpected-new" }
            },
            loadSession: async () => {
              engine2Calls.push("session/load")
              return {
                modes: { currentModeId: AGENT_URI, availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }] },
                configOptions: makeOptions(engine2Model, mode === "omitted-facet" ? undefined : "on"),
              }
            },
            prompt: async () => {
              engine2Calls.push("session/prompt")
              engine2AllowAllAtPrompt = engine2AllowAll
              return { stopReason: "end_turn", text: "failover ok", thoughts: "" }
            },
            cancel: async () => {},
            setMode: async (_sid, modeId) => {
              engine2Calls.push(`session/set_mode:${modeId}`)
              return {}
            },
            setConfigOption: async (_sid, configId, value) => {
              engine2Calls.push(`session/set_config_option:${configId}=${value}`)
              if (configId === "model") {
                engine2Model = String(value)
                return { configOptions: makeOptions(engine2Model, mode === "omitted-facet" ? undefined : engine2AllowAll) }
              }
              if (mode === "unconfirmed-empty") return {}
              if (configId === "allow_all" && value === "off") {
                engine2AllowAll = "off"
                return { configOptions: makeOptions(engine2Model, "off") }
              }
              return {}
            },
            close: async () => {},
          }
        },
      })
      drivers.push(driver)

      const res = await collectStream(
        (await driver.doStream(
          primaryCall(copilotWithFailover, `ses_qfo_${mode}`, [userMsg("run")], "interactive", "ses_parent_qfo"),
        )).stream,
      )
      return { res, spawnCount, engine2Calls, engine2AllowAllAtPrompt, journalEvents }
    }

    const confirmed = await runFailoverReplaceCase("confirm")
    expect(confirmed.spawnCount).toBe(2)
    expect(confirmed.res.error).toBeUndefined()
    expect(confirmed.engine2Calls).toEqual([
      "session/load",
      "session/set_config_option:model=gpt-4.1",
      "session/set_config_option:allow_all=off",
      "session/prompt",
    ])
    expect(confirmed.engine2AllowAllAtPrompt).toBe("off")

    const omitted = await runFailoverReplaceCase("omitted-facet")
    expect(omitted.spawnCount).toBe(2)
    expect(omitted.res.error).toBeDefined()
    expect(omitted.engine2Calls).toEqual([
      "session/load",
      "session/set_config_option:model=gpt-4.1",
    ])
    expect(
      omitted.journalEvents.some((e) => e.event === "refused" && e.reason === "asking-permissions-facet-unadvertised"),
    ).toBe(true)

    const unconfirmed = await runFailoverReplaceCase("unconfirmed-empty")
    expect(unconfirmed.spawnCount).toBe(2)
    expect(unconfirmed.res.error).toBeDefined()
    expect(String(unconfirmed.res.error?.error)).toContain("not confirmed")
    expect(unconfirmed.engine2Calls).toEqual([
      "session/load",
      "session/set_config_option:model=gpt-4.1",
      "session/set_config_option:allow_all=off",
    ])
  })

  test("[m-1] MCP HTTP early client disconnect does not abort an in-flight handler signal, while bridge.close() aborts it cleanly", async () => {
    let sawCancel = false
    let enteredHandler = false
    let releaseHandler: (() => void) | undefined
    const bridge = await startSessionMcpBridge({
      parentSessionID: "ses_mcp_m1_close",
      harnessProviderID: "devin",
      internalAgent: "devin-delegate",
      resolveBridge: () => true,
      checkDepthAllowed: async () => ({ allowed: true }),
      subagentPort: {
        listAgents: async () => [{ id: "reviewer", mode: "subagent", hidden: false }],
        executeSubagent: async (_args, signal) => {
          enteredHandler = true
          signal.addEventListener("abort", () => { sawCancel = true }, { once: true })
          await new Promise<void>((resolve) => { releaseHandler = resolve })
          return { sessionID: "ses_child_m1", status: "running", output: "done" }
        },
      },
    })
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
    }).catch(() => undefined)
    for (let i = 0; i < 100 && !enteredHandler; i += 1) await Bun.sleep(10)
    expect(enteredHandler).toBe(true)
    clientAbort.abort()
    await fetchPromise
    await Bun.sleep(40)
    expect(sawCancel).toBe(false)
    await bridge.close()
    releaseHandler?.()
    expect(sawCancel).toBe(true)
  })

  test("[CS-TEST-01] injected non-host crossOsEnv governs state permissionFloor, permission-gates, and governed artifact upgrade platform checks", async () => {
    const storage = memoryStore()
    let events: AcpEvents | undefined
    let releasePrompt: (() => void) | undefined
    let promptStarted = false
    const winEnv = { platform: "win32" as const, arch: "x64", homeDir: "C:\\Users\\tester", env: {} }
    const winCwd = "C:\\Work\\Repo"
    const binDir = tempWorkspace("acp-v2-16-win32-bin-")
    const binPath = join(binDir, "devin-bin")
    writeFileSync(binPath, "#!/bin/sh\n")
    const upperRealpath = realpathSync(binPath).toUpperCase()
    const pinnedIdentity = {
      path: binPath,
      realpath: upperRealpath,
      sha256: readArtifactIdentity(binPath, []).sha256,
      dependencies: [] as const,
    }
    const servingProvenance = { path: binPath, version: "1.0.0", identity: pinnedIdentity }
    const askedActions: string[] = []
    const bridge: NativePermissionBridge = {
      stage: () => "tok_win32",
      unstage: () => {},
      ask: async (input) => {
        askedActions.push(input.action)
        return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }
      },
    }
    let turnCount = 0
    let newSessionSeq = 0
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: winCwd,
      crossOsEnv: winEnv,
      storage,
      sessionParentage: rootParentage,
      permissionBridge: bridge,
      harnessPolicyEvidence: {
        harness: "devin",
        acpBinary: pinnedIdentity,
        evidence: "test win32 governed identity",
      },
      prepareEngine: () => ({
        acpBinaryProvenance: servingProvenance,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        foreignCoverage: { channels: [], notes: [] },
        spawn: async () => { throw new Error("openSession used") },
      }),
      openSession: async (input) => {
        events = input.events
        const engine: HarnessEngine = {
          alive: true,
          newSession: async () => ({
            sessionId: `foreign-win32-${++newSessionSeq}`,
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
          }),
          prompt: async () => {
            turnCount += 1
            if (turnCount === 1) return { stopReason: "end_turn", text: "upgraded", thoughts: "" }
            promptStarted = true
            await new Promise<void>((resolve) => { releasePrompt = resolve })
            return { stopReason: "end_turn", text: "checked", thoughts: "" }
          },
          cancel: async () => { releasePrompt?.() },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => { releasePrompt?.() },
        }
        const client = createV1CanonicalClient(engine, "devin")
        return {
          client,
          alive: true,
          provenance: servingProvenance,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: () => client.close(),
        }
      },
      spawnEngine: async () => { throw new Error("openSession should be used") },
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" }],
      }),
    })
    drivers.push(driver)

    const runtime = runtimeForDriver(driver)!
    expect(runtime.permissionFloor.platform).toBe("win32")

    // Pre-seed a binding pinned with uppercase realpath; on POSIX host, resolveCrossOsEnv().platform
    // would refuse as path-swap against realpathSync(binPath); injected win32 folds case -> unchanged.
    await storage.set("root-bindings/ses_win32_upgrade", {
      kind: "owned-trajectory",
      version: 1,
      harness: "devin",
      childSessionID: "ses_win32_upgrade",
      foreignSessionID: "foreign-win32-pinned",
      turn: 1,
      phase: "acknowledged",
      digest: "d0",
      consumedInputs: [],
      foreignAck: { turn: 1, stopReason: "end_turn" },
      harnessPolicy: { harness: "devin", acpBinary: pinnedIdentity, version: "1.0.0" },
    })

    const upgraded = await collectStream(
      (await driver.doStream(primaryCall(devinProfile, "ses_win32_upgrade", [userMsg("hello")], "build"))).stream,
    )
    expect(upgraded.error).toBeUndefined()

    // Second driver exercises permission-gates.ts under injected win32 crossOsEnv
    let includeUppercaseEnvDeny = false
    const gatesDriver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: winCwd,
      crossOsEnv: winEnv,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      permissionBridge: bridge,
      spawnEngine: async (input) => {
        events = input.events
        return {
          alive: true,
          newSession: async () => ({
            sessionId: "foreign-win32-gates",
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
          }),
          prompt: async () => {
            promptStarted = true
            await new Promise<void>((resolve) => { releasePrompt = resolve })
            return { stopReason: "end_turn", text: "checked", thoughts: "" }
          },
          cancel: async () => { releasePrompt?.() },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => { releasePrompt?.() },
        }
      },
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: includeUppercaseEnvDeny
          ? [
              { action: "*", resource: "*", effect: "allow" },
              { action: "read", resource: "*.ENV", effect: "deny" },
            ]
          : [{ action: "*", resource: "*", effect: "allow" }],
      }),
    })
    drivers.push(gatesDriver)
    const gatesRuntime = runtimeForDriver(gatesDriver)!
    expect(gatesRuntime.permissionFloor.platform).toBe("win32")
    await gatesRuntime.granularDenies.record({
      harnessId: "devin",
      projectRoot: winCwd,
      action: "read",
      resource: "secret.env",
    })

    const active = await gatesDriver.doStream(
      primaryCall(devinProfile, "ses_win32_gates", [userMsg("check permissions")], "build"),
    )
    const activeDone = collectStream(active.stream)
    for (let i = 0; i < 100 && !promptStarted; i += 1) await Bun.sleep(5)
    expect(promptStarted).toBe(true)

    // Win32 case-insensitive workspace path inside C:\Work\Repo emits only `read` (no `external_directory` gate)
    askedActions.length = 0
    const insideWinPath: PermissionRequestParams = {
      sessionId: "foreign-win32-gates",
      toolCall: { toolCallId: "tc_win_ok", kind: "read", title: "Read", rawInput: { path: "c:\\work\\repo\\src\\app.ts" } },
      options: ALLOW_OPTIONS,
    }
    expect(await events!.onPermission!(insideWinPath)).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(askedActions).toEqual(["read"])

    // Without matching host deny rule, exact granular deny cancels immediately without asking
    askedActions.length = 0
    const deniedWinPath: PermissionRequestParams = {
      sessionId: "foreign-win32-gates",
      toolCall: { toolCallId: "tc_win_deny", kind: "read", title: "Read", rawInput: { path: "c:\\work\\repo\\secret.env" } },
      options: ALLOW_OPTIONS,
    }
    expect(await events!.onPermission!(deniedWinPath)).toEqual({ outcome: "selected", optionId: "perm-reject" })
    expect(askedActions).toEqual([])

    // With uppercase `*.ENV` host deny rule, injected win32 platform folds case in evaluateGranularDenyPrecedence
    // so host-deny takes precedence over granular-deny (on POSIX host it would miss `*.ENV` and stay cancelled).
    includeUppercaseEnvDeny = true
    askedActions.length = 0
    const hostPrecedenceWinPath: PermissionRequestParams = {
      sessionId: "foreign-win32-gates",
      toolCall: { toolCallId: "tc_win_host_prec", kind: "read", title: "Read", rawInput: { path: "c:\\work\\repo\\secret.env" } },
      options: ALLOW_OPTIONS,
    }
    expect(await events!.onPermission!(hostPrecedenceWinPath)).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(askedActions).toEqual(["read"])

    releasePrompt?.()
    const finished = await activeDone
    expect(finished.error).toBeUndefined()
  })
})
