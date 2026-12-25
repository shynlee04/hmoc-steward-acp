import { afterEach, describe, expect, test } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { createTurnAuthority, end, owns } from "../src/core/turn-authority"
import { BRIDGE_FENCE } from "../src/opencode/bridge/directive"
import type { BridgeCatalog } from "../src/opencode/bridge/request"
import { createNativeDelegationDriver } from "../src/opencode/provider-adapter"
import { sessionOwnershipRegistryFor } from "../src/opencode/runtime/session-ownership"
import type { OwnedTrajectoryBinding } from "../src/opencode/provider-types"
import { bridgeFinishEmit, bridgePendingFor } from "../src/opencode/runtime/bridge-turn"
import { emptyUsage } from "../src/opencode/runtime/language-stream"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import {
  collectStream,
  createGatedStorage,
  createScriptedOpenSession,
  deferred,
  PLAN_16_PROVIDER_ROWS,
  primaryCall,
  userMsg,
} from "./support/acp-v2-71-barriers"

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
})

const devinRow = PLAN_16_PROVIDER_ROWS[0]!

const makeBridgeCatalog = (): BridgeCatalog => ({
  profiles: [devinRow.profile],
  agents: [
    {
      id: "researcher",
      mode: "subagent",
      model: { providerID: "openai", id: "gpt-6.3-astra" },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    },
    {
      id: "devin-delegate",
      mode: "subagent",
      model: { providerID: "devin", id: "swe-2-high" },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    },
  ],
  models: [{ providerID: "openai", id: "gpt-6.3-astra", enabled: true }],
  tools: [{ name: "subagent", input: { type: "object" } }],
})

const heldDirectiveText = (nonce: string, sessionID?: string): string =>
  [
    "Planning delegation.",
    `\`\`\`${BRIDGE_FENCE}`,
    JSON.stringify({
      nonce,
      capability: "delegate",
      target: { agent: "researcher" },
      description: "Inspect module seams",
      prompt: "Check module boundaries and report findings.",
      ...(sessionID === undefined ? {} : { sessionID }),
    }),
    "```",
  ].join("\n")

const nonceForSession = (map: ReadonlyMap<string, string>, sessionID: string): string => {
  for (const [nonce, owner] of map.entries()) {
    if (owner === sessionID) return nonce
  }
  throw new Error(`missing minted bridge nonce for ${sessionID}`)
}

describe("ACP-V2-71 S1: TurnAuthority transitions & bridge emission fencing", () => {
  test("TurnAuthority reducer enforces exact 3-tuple ownership, first terminal wins, and monotonic generations across forget/reload", () => {
    const key1 = { sessionID: "ses_auth_core", generation: 1, turnId: "t1" }
    const key2 = { sessionID: "ses_auth_core", generation: 2, turnId: "t2" }
    const active = createTurnAuthority(key1)
    expect(owns(active, key1)).toBe(true)
    expect(owns(active, { ...key1, turnId: "t_other" })).toBe(false)
    expect(owns(active, key2)).toBe(false)

    // Mismatched end is a no-op.
    const unchanged = end(active, key2, "cancelled")
    expect(unchanged).toBe(active)
    expect(owns(unchanged, key1)).toBe(true)

    // First terminal wins; stale or repeated ends never overwrite or revive.
    const cancelled = end(active, key1, "cancelled")
    expect(cancelled.state).toBe("cancelled")
    expect(owns(cancelled, key1)).toBe(false)
    const repeated = end(cancelled, key1, "settled")
    expect(repeated).toBe(cancelled)
    expect(repeated.state).toBe("cancelled")

    // Process-global monotonic generation across forgetSession and reload.
    const cwd = `/tmp/acp71-auth-${Math.random().toString(36).slice(2)}`
    const regA = sessionOwnershipRegistryFor(cwd)
    const g1 = regA.allocateTurnAuthority("ses_mono", "turn_1")
    const g2 = regA.allocateTurnAuthority("ses_mono", "turn_2")
    expect(g2.generation).toBeGreaterThan(g1.generation)
    expect(regA.ownsTurnAuthority(g1)).toBe(false)
    expect(regA.ownsTurnAuthority(g2)).toBe(true)
    regA.forgetSession("ses_mono")

    const regB = sessionOwnershipRegistryFor(cwd)
    const g3 = regB.allocateTurnAuthority("ses_mono", "turn_3")
    expect(g3.generation).toBeGreaterThan(g2.generation)
    expect(regB.ownsTurnAuthority(g2)).toBe(false)
    expect(regB.ownsTurnAuthority(g3)).toBe(true)
    regB.endTurnAuthority(g3, "settled")
    expect(regB.ownsTurnAuthority(g3)).toBe(false)
    // Stale end cannot mutate g3's terminal state.
    regB.endTurnAuthority(g3, "cancelled")
    expect(regB.currentTurnAuthority("ses_mono")?.state).toBe("settled")
  })

  test("S1: held bridge directive through normal finish, steer + cancelled, and steer + late end_turn emits executable calls 1/0/0 with zero revoked ledger entries", async () => {
    const cwd = `/tmp/acp71-s1-${Math.random().toString(36).slice(2)}`
    const scenarios = ["normal", "steer-cancelled", "steer-late-end-turn"] as const
    const executableEmissions: number[] = []
    const ledgerCounts: number[] = []

    for (const scenario of scenarios) {
      const storage = createGatedStorage()
      const sessionID = `ses_s1_${scenario}`
      const promptStarted = deferred<void>()
      const releasePrompt = deferred<void>()
      let seenNonce = ""

      const driver = createNativeDelegationDriver({
        profile: devinRow.profile,
        cwd,
        storage,
        bridge: true,
        bridgeCatalog: async () => makeBridgeCatalog(),
        sessionParentage: rootParentage,
        roleScope: async () => ({ kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }], complete: true }),
        spawnEngine: async () => {
          throw new Error("unused")
        },
        openSession: createScriptedOpenSession(devinRow, {
          onPrompt: async ({ sessionId, events }) => {
            const rtNow = runtimeForDriver(driver)!
            seenNonce = nonceForSession(rtNow.bridgeNonceOwner, sessionID)
            const directive = heldDirectiveText(seenNonce)
            events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: directive } }, {})
            promptStarted.resolve()
            if (scenario !== "normal") await releasePrompt.promise
            return {
              stopReason: scenario === "steer-cancelled" ? "cancelled" : "end_turn",
              text: directive,
              thoughts: "",
            }
          },
        }),
      })
      cleanups.push(() => driver.close())

      const prompt = [userMsg("delegate research")]
      const stamp = simulatedNativeIds(devinRow.profile.provider)
      const streamRes = await driver.doStream(primaryCall(devinRow.profile, sessionID, prompt, stamp))
      const collected = collectStream(streamRes.stream)

      await promptStarted.promise
      if (scenario !== "normal") {
        // Steer-preempt revokes turn authority synchronously; resolve prompt right after so preemptTurn settles cleanly.
        const preempted = driver.preemptTurn?.(sessionID, { emitCancelFinish: true })
        await Promise.resolve()
        releasePrompt.resolve()
        await preempted
      }

      const { parts } = await collected
      const toolCalls = parts.filter((part) => part.type === "tool-call")
      executableEmissions.push(toolCalls.length)

      const rt = runtimeForDriver(driver)
      expect(rt).toBeDefined()
      const ledger = bridgePendingFor(rt!, `root-bindings/${sessionID}`)
      const recordedCalls = toolCalls.map((part) => (part.type === "tool-call" ? ledger.pending(part.toolCallId) : undefined)).filter((entry) => entry !== undefined)
      ledgerCounts.push(recordedCalls.length)
      if (scenario === "normal") {
        expect(rt!.bridgeEmittedTurn.get(seenNonce)).toBe(1)
      } else {
        expect(rt!.bridgeEmittedTurn.get(seenNonce)).toBeUndefined()
      }
    }

    expect(executableEmissions).toEqual([1, 0, 0])
    expect(ledgerCounts).toEqual([1, 0, 0])
  })

  for (const revokePoint of ["after-parse", "during-catalog", "during-continuation", "before-commit-fence"] as const) {
    test(`S1: revoking turn authority ${revokePoint} causes zero grant consumption, zero ledger insertion, and zero executable output`, async () => {
      const cwd = `/tmp/acp71-s1-fence-${revokePoint}-${Math.random().toString(36).slice(2)}`
      const storage = createGatedStorage()
      const catalogEntered = deferred<void>()
      const catalogRelease = deferred<void>()
      const contEntered = deferred<void>()
      const contRelease = deferred<void>()

      const driver = createNativeDelegationDriver({
        profile: devinRow.profile,
        cwd,
        storage,
        bridge: true,
        bridgeCatalog: async () => {
          if (revokePoint === "during-catalog") {
            catalogEntered.resolve()
            await catalogRelease.promise
          }
          return makeBridgeCatalog()
        },
        bridgeContinuation: async () => {
          if (revokePoint === "during-continuation") {
            contEntered.resolve()
            await contRelease.promise
          }
          return {
            kind: "identified",
            identity: {
              parentID: "ses_parent_fence",
              agent: "researcher",
              model: { providerID: "openai", id: "gpt-6.3-astra" },
              permissions: [{ action: "*", resource: "*", effect: "allow" }],
            },
          }
        },
        sessionParentage: rootParentage,
        spawnEngine: async () => {
          throw new Error("unused")
        },
        openSession: createScriptedOpenSession(devinRow),
      })
      cleanups.push(() => driver.close())

      const rt = runtimeForDriver(driver)!
      const sessionID = "ses_parent_fence"
      const key = `root-bindings/${sessionID}`
      const nonce = "11111111-2222-3333-4444-555555555555"
      rt.bridgeNonceOwner.set(nonce, sessionID)

      const sent: OwnedTrajectoryBinding = {
        kind: "owned-trajectory",
        version: 1,
        harness: "devin",
        childSessionID: sessionID,
        foreignSessionID: "fs_fence_1",
        turn: 1,
        phase: "sent",
        digest: "d1",
        foreignAck: null,
        bridge: { enabled: true, nonce, allowedTargets: ["researcher"] },
      }

      let owned = true
      let checkCount = 0
      const emittedParts: LanguageModelV3StreamPart[] = []
      const directiveText = heldDirectiveText(
        nonce,
        revokePoint === "during-continuation" ? "ses_child_cont_1" : undefined,
      )

      const pendingEmit = bridgeFinishEmit(
        rt,
        { key, sent },
        { unified: "stop", raw: "end_turn" },
        false,
        directiveText,
        emptyUsage(),
        {},
        {
          ownsAttempt: () => {
            checkCount += 1
            if (revokePoint === "after-parse" && checkCount === 2) owned = false
            // Checks: 1 entry, 2 after-parse, 3 after-catalog, (optional 4 after-continuation), final synchronous commit fence.
            if (revokePoint === "before-commit-fence" && checkCount === 4) owned = false
            return owned
          },
          commitParts: (parts) => {
            emittedParts.push(...parts)
            return true
          },
        },
      )

      if (revokePoint === "during-catalog") {
        await catalogEntered.promise
        owned = false
        catalogRelease.resolve()
      } else if (revokePoint === "during-continuation") {
        await contEntered.promise
        owned = false
        contRelease.resolve()
      }

      const outcome = await pendingEmit
      expect(outcome).toEqual({ kind: "revoked" })
      expect(emittedParts).toEqual([])
      expect(rt.bridgeEmittedTurn.get(nonce)).toBeUndefined()
      expect(rt.bridgePendings.get(key)).toBeUndefined()
    })
  }

  test("S1: ordinary pre-emitted work reconciles once and never mints a duplicate tool call", async () => {
    const cwd = `/tmp/acp71-s1-dedupe-${Math.random().toString(36).slice(2)}`
    const storage = createGatedStorage()
    const driver = createNativeDelegationDriver({
      profile: devinRow.profile,
      cwd,
      storage,
      bridge: true,
      bridgeCatalog: async () => makeBridgeCatalog(),
      sessionParentage: rootParentage,
      spawnEngine: async () => {
        throw new Error("unused")
      },
      openSession: createScriptedOpenSession(devinRow),
    })
    cleanups.push(() => driver.close())

    const rt = runtimeForDriver(driver)!
    const sessionID = "ses_s1_once"
    const key = `root-bindings/${sessionID}`
    const nonce = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    rt.bridgeNonceOwner.set(nonce, sessionID)

    const sent: OwnedTrajectoryBinding = {
      kind: "owned-trajectory",
      version: 1,
      harness: "devin",
      childSessionID: sessionID,
      foreignSessionID: "fs_once_1",
      turn: 1,
      phase: "sent",
      digest: "d1",
      foreignAck: null,
      bridge: { enabled: true, nonce, allowedTargets: ["researcher"] },
    }
    const directive = heldDirectiveText(nonce)
    const commits: LanguageModelV3StreamPart[][] = []

    const first = await bridgeFinishEmit(rt, { key, sent }, { unified: "stop", raw: "end_turn" }, false, directive, emptyUsage(), {}, {
      ownsAttempt: () => true,
      commitParts: (parts) => {
        commits.push([...parts])
        return true
      },
    })
    expect(first).toEqual({ kind: "emitted" })
    expect(commits).toHaveLength(1)
    expect(commits[0]!.filter((p) => p.type === "tool-call")).toHaveLength(1)

    // Replaying the same turn directive after nonce consumption never mints a second tool call.
    const second = await bridgeFinishEmit(rt, { key, sent }, { unified: "stop", raw: "end_turn" }, false, directive, emptyUsage(), {}, {
      ownsAttempt: () => true,
      commitParts: (parts) => {
        commits.push([...parts])
        return true
      },
    })
    expect(second.kind).not.toBe("emitted")
    expect(commits).toHaveLength(1)
  })
})
