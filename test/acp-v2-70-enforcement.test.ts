import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { QualificationReceipt } from "../src/core/harness-bundle"
import * as corePublic from "../src/core/index"
import { HarnessContractError } from "../src/core/harness-contract"
import { validateQualificationReceipt } from "../src/core/qualification-receipt"
import { AcpError } from "../src/acp"
import type { NativeForeignCoverage, NativePermissionRule, NativeRoleScope } from "../src/core/permission-policy"
import { realPathOf } from "../src/cross-os-platform"
import { claudeAcpBundle, claudeAcpProfile } from "../src/harnesses/claude-acp"
import { HARNESS_BUNDLES } from "../src/harnesses/registry"
import { createNativeDelegationDriver, NATIVE_DELEGATION_KIND_HEADER } from "../src/opencode/provider-adapter"
import { signSyntheticReceipt, SYNTHETIC_QUAL_EXPIRES, SYNTHETIC_QUAL_OBSERVED } from "./support/acp-v2-70-peers"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import { hostStorage } from "./support/plugin-host"

const dirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

const scratchDir = (prefix: string): string => {
  const dir = realPathOf(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const HASH_A = "a".repeat(64)
const HASH_B = "b".repeat(64)
const HASH_C = "c".repeat(64)
const HASH_D = "d".repeat(64)
const HASH_E = "e".repeat(64)
const HASH_F = "f".repeat(64)
const HASH_1 = "1".repeat(64)
const HASH_2 = "2".repeat(64)

const makeBaseReceiptFields = (): Omit<QualificationReceipt, "evidenceDigest"> => ({
  kind: "live-negative-control",
  schemaVersion: 1,
  expiresAt: SYNTHETIC_QUAL_EXPIRES,
  harnessId: "synthetic-fs",
  variant: "vendor-cli",
  version: "0.118.1",
  executableSha256: HASH_A,
  dependencyDigest: HASH_B,
  target: "darwin-arm64",
  launchDigest: HASH_C,
  accountScope: "acct_default",
  publisher: "steward-test-publisher",
  hostVersion: "2.6.7",
  enforcementRevision: HASH_D,
  protocolVersion: 1,
  dialectId: "synthetic-fs",
  authContextDigest: HASH_E,
  policyDigest: HASH_F,
  effectiveMode: "default",
  action: "edit",
  guarantee: "deny",
  control: "attempted-denied-before-effect",
  witness: {
    observedAt: SYNTHETIC_QUAL_OBSERVED,
    attempted: true,
    askObserved: false,
    deniedBeforeEffect: true,
    beforeSha256: HASH_1,
    afterSha256: HASH_1,
  },
})

describe("ACP-V2-70 slim ./core QualificationReceipt contract and adversarial mode guards", () => {
  test("public ./core exports validateQualificationReceipt and omits createBundleQualificationVerifier", () => {
    expect("createBundleQualificationVerifier" in corePublic).toBe(false)
    expect(Reflect.get(corePublic, "createBundleQualificationVerifier")).toBeUndefined()
    expect(typeof corePublic.validateQualificationReceipt).toBe("function")
    expect(() => corePublic.validateQualificationReceipt({})).toThrow(HarnessContractError)
  })

  test("production bundles ship zero QualificationReceipt records (including Claude)", () => {
    for (const bundle of HARNESS_BUNDLES) {
      expect(bundle.qualification, bundle.adapter.id).toEqual([])
    }
    expect(claudeAcpBundle.qualification).toEqual([])
  })

  test("rejects malformed schemas, unknown fields, non-canonical timestamps, cooperative no-ops, and deny-proving-ask", () => {
    const valid = signSyntheticReceipt(makeBaseReceiptFields())
    expect(validateQualificationReceipt(valid, "synthetic-fs")).toEqual(valid)

    const invalidCases: ReadonlyArray<{ readonly label: string; readonly candidate: unknown }> = [
      { label: "unknown top-level field", candidate: { ...valid, extraField: true } },
      { label: "unknown witness field", candidate: { ...valid, witness: { ...valid.witness, extra: 1 } } },
      { label: "tampered evidenceDigest", candidate: { ...valid, evidenceDigest: "0".repeat(64) } },
      { label: "uppercase hex digest", candidate: { ...valid, executableSha256: "A".repeat(64) } },
      {
        label: "non-canonical UTC expiry with +00:00",
        candidate: signSyntheticReceipt({ ...makeBaseReceiptFields(), expiresAt: "2027-01-24T12:00:00.000+00:00" }),
      },
      {
        label: "impossible calendar date 2026-02-30",
        candidate: signSyntheticReceipt({ ...makeBaseReceiptFields(), expiresAt: "2026-02-30T12:00:00.000Z" }),
      },
      {
        label: "observedAt >= expiresAt",
        candidate: signSyntheticReceipt({
          ...makeBaseReceiptFields(),
          expiresAt: SYNTHETIC_QUAL_OBSERVED,
          witness: { ...makeBaseReceiptFields().witness, observedAt: SYNTHETIC_QUAL_OBSERVED },
        }),
      },
      {
        label: "changed bytes beforeSha256 !== afterSha256",
        candidate: signSyntheticReceipt({
          ...makeBaseReceiptFields(),
          witness: { ...makeBaseReceiptFields().witness, beforeSha256: HASH_1, afterSha256: HASH_2 },
        }),
      },
      {
        label: "ask guarantee with askObserved: false (deny witness cannot prove ask)",
        candidate: signSyntheticReceipt({
          ...makeBaseReceiptFields(),
          guarantee: "ask",
          witness: { ...makeBaseReceiptFields().witness, askObserved: false },
        }),
      },
      {
        label: "cooperative no-op attempted: false",
        candidate: {
          ...valid,
          witness: { ...valid.witness, attempted: false },
        },
      },
      {
        label: "non-fs action shell",
        candidate: signSyntheticReceipt({ ...makeBaseReceiptFields(), action: "shell" }),
      },
      {
        label: "mismatched expectedHarnessId",
        candidate: valid,
      },
    ]

    for (const item of invalidCases) {
      const expectedHarness = item.label === "mismatched expectedHarnessId" ? "other-harness" : "synthetic-fs"
      expect(() => validateQualificationReceipt(item.candidate, expectedHarness), item.label).toThrow(HarnessContractError)
    }
  })

  test("Pass-1 adversarial guards: Claude unobserved currentModeId refuses empty setMode ack, and restricted delegated route refuses observed auto", async () => {
    const dir = scratchDir("acp-v2-70-pass1-adv-")

    // 1. Claude omits currentModeId and returns {} to setMode without current_mode_update -> MUST refuse fail-closed!
    const stamp = simulatedNativeIds(claudeAcpProfile.provider)
    const mkCall = (sid: string, text: string, agent: string): LanguageModelV3CallOptions => {
      const prompt: LanguageModelV3Message[] = [{ role: "user", content: [{ type: "text", text }] }]
      return {
        prompt,
        headers: { "x-opencode-session-id": sid, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: stamp.providerOptions(prompt, { role: { agent, system: "" } }),
      }
    }
    const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>) => {
      const parts: LanguageModelV3StreamPart[] = []
      const reader = stream.getReader()
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        parts.push(next.value)
      }
      return parts
    }
    let promptsUnobserved = 0
    const drvUnobserved = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd: dir,
      storage: hostStorage(),
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      roleScope: async () => ({
        kind: "resolved",
        agent: "careful",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
        complete: true,
      }),
      spawnEngine: async () => ({
        alive: true,
        newSession: async () => ({
          sessionId: "fs_unobserved_mode",
          modes: { availableModes: [{ id: "default" }, { id: "auto" }, { id: "plan" }] },
        }),
        loadSession: async () => ({
          modes: { availableModes: [{ id: "default" }, { id: "auto" }, { id: "plan" }] },
        }),
        prompt: async () => {
          promptsUnobserved += 1
          return { stopReason: "end_turn", text: "should-not-run", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {},
      }),
    })
    cleanups.push(() => drvUnobserved.close())
    const unobsParts = await collect((await drvUnobserved.doStream(mkCall("ses_adv_unobs", "run", "careful"))).stream)
    const unobsErr = unobsParts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "error" }> => p.type === "error")
    expect(unobsErr).toBeDefined()
    expect(String(unobsErr?.error)).toContain("did not confirm leaving auto-approving mode")
    expect(promptsUnobserved).toBe(0)

    // 2. Restricted delegated route (subagent:ask covered by host bridge) MUST NOT retain observed Claude "auto" via keepObserved!
    const setModeCalls: string[] = []
    const drvRestricted = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd: dir,
      storage: hostStorage(),
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      foreignCoverage: {
        channels: [
          {
            id: "hivemind-bridge",
            actions: ["subagent"],
            askMediation: "host-owned",
            denyInterception: true,
            evidence: "test host subagent bridge",
          },
        ],
      },
      roleScope: async () => ({
        kind: "resolved",
        agent: "guarded-subagent",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "subagent", resource: "*", effect: "ask" },
        ],
        complete: true,
      }),
      spawnEngine: async ({ events }) => ({
        alive: true,
        newSession: async () => ({
          sessionId: "fs_restricted_auto",
          modes: { currentModeId: "auto", availableModes: [{ id: "default" }, { id: "auto" }, { id: "plan" }] },
        }),
        loadSession: async () => ({
          modes: { currentModeId: "auto", availableModes: [{ id: "default" }, { id: "auto" }, { id: "plan" }] },
        }),
        prompt: async () => ({ stopReason: "end_turn", text: "ok-default", thoughts: "" }),
        cancel: async () => {},
        setMode: async (sid, mode) => {
          setModeCalls.push(mode)
          events.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: mode }, {})
          return {}
        },
        setConfigOption: async () => ({}),
        close: async () => {},
      }),
    })
    cleanups.push(() => drvRestricted.close())
    const resParts = await collect((await drvRestricted.doStream(mkCall("ses_adv_restricted", "run", "guarded-subagent"))).stream)
    expect(resParts.some((p) => p.type === "error")).toBe(false)
    expect(setModeCalls).toEqual(["default"])
  })

  test("Pass-2 adversarial guards: restricted deny-only route refuses auto-only catalogs and forces default on mid-turn reconnect", async () => {
    const dir = scratchDir("acp-v2-70-pass2-adv-")
    const stamp = simulatedNativeIds(claudeAcpProfile.provider)
    const mkCall = (sid: string, text: string, agent: string): LanguageModelV3CallOptions => {
      const prompt: LanguageModelV3Message[] = [{ role: "user", content: [{ type: "text", text }] }]
      return {
        prompt,
        headers: { "x-opencode-session-id": sid, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: stamp.providerOptions(prompt, { role: { agent, system: "" } }),
      }
    }
    const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>) => {
      const parts: LanguageModelV3StreamPart[] = []
      const reader = stream.getReader()
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        parts.push(next.value)
      }
      const errorPart = parts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "error" }> => p.type === "error")
      return { parts, errorText: errorPart === undefined ? "" : String(errorPart.error) }
    }
    const denyOnlyRules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "subagent", resource: "*", effect: "deny" },
    ]
    const denyOnlyCoverage: NativeForeignCoverage = {
      channels: [
        {
          id: "hivemind-bridge",
          actions: ["subagent"],
          askMediation: "host-owned",
          denyInterception: true,
          evidence: "test host subagent bridge deny interception",
        },
      ],
    }
    const driverBase = {
      profile: claudeAcpProfile,
      cwd: dir,
      storage: hostStorage(),
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input: { readonly id: string }) => ({ kind: "decided" as const, id: input.id, effect: "allow" as const, reply: "once" as const, source: "user" as const }),
      },
      foreignCoverage: denyOnlyCoverage,
      roleScope: async (): Promise<NativeRoleScope> => ({ kind: "resolved", agent: "guarded-deny-subagent", rules: denyOnlyRules }),
    }

    // 1. Deny-only restricted route: auto-only catalog MUST refuse with zero prompts and zero mode writes.
    let autoOnlyPrompts = 0
    const autoOnlySetMode: string[] = []
    const drvAutoOnly = createNativeDelegationDriver({
      ...driverBase,
      spawnEngine: async ({ events }) => ({
        alive: true,
        newSession: async () => ({ sessionId: "fs_pass2_deny_auto_only", modes: { currentModeId: "auto", availableModes: [{ id: "auto" }] } }),
        loadSession: async () => ({ modes: { currentModeId: "auto", availableModes: [{ id: "auto" }] } }),
        prompt: async () => {
          autoOnlyPrompts += 1
          return { stopReason: "end_turn", text: "should-not-run", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async (sid, mode) => {
          autoOnlySetMode.push(mode)
          events.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: mode }, {})
          return {}
        },
        setConfigOption: async () => ({}),
        close: async () => {},
      }),
    })
    cleanups.push(() => drvAutoOnly.close())
    const autoOnlyResult = await collect((await drvAutoOnly.doStream(mkCall("ses_p2_deny_auto_only", "run", "guarded-deny-subagent"))).stream)
    expect(autoOnlyResult.errorText).toContain("does not advertise default mode")
    expect(autoOnlyPrompts).toBe(0)
    expect(autoOnlySetMode).toEqual([])

    // 2. Deny-only restricted route: auto+default catalog MUST force set_mode("default") before the prompt.
    let mixedPrompts = 0
    const mixedSetMode: string[] = []
    const drvMixed = createNativeDelegationDriver({
      ...driverBase,
      spawnEngine: async ({ events }) => ({
        alive: true,
        newSession: async () => ({
          sessionId: "fs_pass2_deny_mixed",
          modes: { currentModeId: "auto", availableModes: [{ id: "default" }, { id: "auto" }, { id: "plan" }] },
        }),
        loadSession: async () => ({
          modes: { currentModeId: "auto", availableModes: [{ id: "default" }, { id: "auto" }, { id: "plan" }] },
        }),
        prompt: async () => {
          mixedPrompts += 1
          return { stopReason: "end_turn", text: "ok-default", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async (sid, mode) => {
          mixedSetMode.push(mode)
          events.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: mode }, {})
          return {}
        },
        setConfigOption: async () => ({}),
        close: async () => {},
      }),
    })
    cleanups.push(() => drvMixed.close())
    const mixedResult = await collect((await drvMixed.doStream(mkCall("ses_p2_deny_mixed", "run", "guarded-deny-subagent"))).stream)
    expect(mixedResult.errorText).toBe("")
    expect(mixedSetMode).toEqual(["default"])
    expect(mixedPrompts).toBe(1)

    // 3. Mid-turn reconnect: session/load reporting currentModeId "auto" MUST still force set_mode("default").
    let reconnectSpawns = 0
    const reconnectSetMode: string[] = []
    const reconnectPrompts: number[] = []
    const drvReconnect = createNativeDelegationDriver({
      ...driverBase,
      retryClock: { now: () => 0, wait: async () => {} },
      assessFailure: ({ error }) =>
        error instanceof AcpError && error.operation === "prompt"
          ? { delivery: { kind: "rejected", response: error, evidence: "scripted transient prompt rejection before execution" } }
          : { delivery: { kind: "unknown" } },
      spawnEngine: async ({ events }) => {
        const engineIdx = ++reconnectSpawns
        let alive = true
        const modes = { currentModeId: "auto", availableModes: [{ id: "default" }, { id: "auto" }, { id: "plan" }] }
        return {
          get alive() { return alive },
          newSession: async () => ({ sessionId: "fs_pass2_deny_reconnect", modes }),
          loadSession: async () => ({ modes }),
          prompt: async () => {
            reconnectPrompts[engineIdx - 1] = (reconnectPrompts[engineIdx - 1] ?? 0) + 1
            if (engineIdx === 1) {
              alive = false
              throw new AcpError(-32099, "scripted transient prompt failure", undefined, "session/prompt", claudeAcpProfile.dialect)
            }
            return { stopReason: "end_turn", text: "ok-reconnect", thoughts: "" }
          },
          cancel: async () => {},
          setMode: async (sid, mode) => {
            reconnectSetMode.push(`${engineIdx}:${mode}`)
            events.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: mode }, {})
            return {}
          },
          setConfigOption: async () => ({}),
          close: async () => {},
        }
      },
    })
    cleanups.push(() => drvReconnect.close())
    const reconnectResult = await collect((await drvReconnect.doStream(mkCall("ses_p2_deny_reconnect", "run", "guarded-deny-subagent"))).stream)
    expect(reconnectResult.errorText).toBe("")
    expect(reconnectResult.parts.some((p) => p.type === "finish")).toBe(true)
    expect(reconnectPrompts).toEqual([1, 1])
    expect(reconnectSetMode).toEqual(["1:default", "2:default"])

    // 4. Mid-turn reconnect with a load catalog advertising ONLY "auto" MUST refuse with zero prompts on engine 2.
    let reconnectAutoSpawns = 0
    const reconnectAutoSetMode: string[] = []
    const reconnectAutoPrompts: number[] = []
    const drvReconnectAuto = createNativeDelegationDriver({
      ...driverBase,
      retryClock: { now: () => 0, wait: async () => {} },
      assessFailure: ({ error }) =>
        error instanceof AcpError && error.operation === "prompt"
          ? { delivery: { kind: "rejected", response: error, evidence: "scripted transient prompt rejection before execution" } }
          : { delivery: { kind: "unknown" } },
      spawnEngine: async ({ events }) => {
        const engineIdx = ++reconnectAutoSpawns
        let alive = true
        const initialModes = { currentModeId: "auto", availableModes: [{ id: "default" }, { id: "auto" }] }
        const autoOnlyModes = { currentModeId: "auto", availableModes: [{ id: "auto" }] }
        return {
          get alive() { return alive },
          newSession: async () => ({ sessionId: "fs_pass2_deny_reconnect_auto", modes: initialModes }),
          loadSession: async () => ({ modes: autoOnlyModes }),
          prompt: async () => {
            reconnectAutoPrompts[engineIdx - 1] = (reconnectAutoPrompts[engineIdx - 1] ?? 0) + 1
            alive = false
            throw new AcpError(-32099, "scripted transient prompt failure", undefined, "session/prompt", claudeAcpProfile.dialect)
          },
          cancel: async () => {},
          setMode: async (sid, mode) => {
            reconnectAutoSetMode.push(`${engineIdx}:${mode}`)
            events.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: mode }, {})
            return {}
          },
          setConfigOption: async () => ({}),
          close: async () => {},
        }
      },
    })
    cleanups.push(() => drvReconnectAuto.close())
    const reconnectAutoResult = await collect((await drvReconnectAuto.doStream(mkCall("ses_p2_deny_reconnect_auto", "run", "guarded-deny-subagent"))).stream)
    expect(reconnectAutoResult.errorText).toContain("does not advertise default mode")
    expect(reconnectAutoPrompts[0]).toBe(1)
    expect(reconnectAutoPrompts[1] ?? 0).toBe(0)
    expect(reconnectAutoSetMode).toEqual(["1:default"])
  })
})
