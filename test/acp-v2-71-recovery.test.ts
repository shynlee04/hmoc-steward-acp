import { afterEach, describe, expect, test } from "bun:test"
import { createNativeDelegationDriver, readGuardedBindingKey } from "../src/opencode/provider-adapter"
import type { OwnedTrajectoryBinding } from "../src/opencode/provider-types"
import { readSessionBindingDocument } from "../src/opencode/runtime/binding-format"
import { reconcileAmbiguous, settlementObserved } from "../src/opencode/runtime/binding-recovery"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import {
  assistantMsg,
  collectStream,
  createGatedStorage,
  createScriptedOpenSession,
  defaultConfigOptionsForRow,
  deferred,
  PLAN_16_PROVIDER_ROWS,
  primaryCall,
  userMsg,
} from "./support/acp-v2-71-barriers"

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
})

const allowAllScope = async () => ({
  kind: "resolved" as const,
  agent: "build",
  rules: [{ action: "*", resource: "*", effect: "allow" as const }],
  complete: true,
})

describe("ACP-V2-71 ADR-008 Decision 28 recovery & replacement switch fencing", () => {
  test("settlementObserved distrusts legacy reconciled and synthetic recovered stops", () => {
    const base: OwnedTrajectoryBinding = {
      kind: "owned-trajectory",
      version: 1,
      harness: "devin",
      childSessionID: "ses_check",
      foreignSessionID: "fs_check",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
    }
    expect(settlementObserved(base)).toBe(true)
    expect(settlementObserved({ ...base, foreignAck: { turn: 1, stopReason: "reconciled" } })).toBe(false)
    expect(settlementObserved({ ...base, foreignAck: { turn: 1, stopReason: "recovered" } })).toBe(false)
    expect(settlementObserved({ ...base, phase: "accepted", foreignAck: null })).toBe(false)
    expect(settlementObserved({ ...base, phase: "sent", foreignAck: null })).toBe(false)
  })

  for (const startPhase of ["sent", "accepted"] as const) {
    test(`ADR-008 Row 1 (${startPhase}): unique exact tail echo (empty & assistant tail) persists accepted + foreignAck:null and pauses visibly on initial AND repeated loads`, async () => {
      for (const tailKind of ["empty-tail", "assistant-tail"] as const) {
        const cwd = `/tmp/acp71-rec-r1-${startPhase}-${tailKind}-${Math.random().toString(36).slice(2)}`
        const sessionID = `ses_r1_${startPhase}_${tailKind}`
        const storage = createGatedStorage()
        const devin = PLAN_16_PROVIDER_ROWS[0]!
        const stamp = simulatedNativeIds(devin.profile.provider)
        const sentText = "exact prompt payload"
        const journal: Record<string, unknown>[] = []
        let prompts = 0
        let configWrites = 0
        let newSessions = 0

        storage.map.set(`root-bindings/${sessionID}`, {
          kind: "owned-trajectory",
          version: 1,
          harness: "devin",
          childSessionID: sessionID,
          foreignSessionID: "fs_r1_1",
          turn: 1,
          phase: startPhase,
          digest: "d1",
          sentText,
          foreignAck: null,
          consumedInputs: ["msg_1"],
          creationAdmission: "admitted",
          creationCatalog: { source: "session/new", model: devin.defaultModel },
          creationApplied: { model: devin.defaultModel },
        })

        const driver = createNativeDelegationDriver({
          profile: devin.profile,
          cwd,
          storage,
          sessionParentage: rootParentage,
          roleScope: allowAllScope,
          bridgeJournal: (entry) => journal.push(entry),
          spawnEngine: async () => { throw new Error("unused") },
          openSession: createScriptedOpenSession(devin, {
            onNewSession: () => {
              newSessions += 1
              return { sessionId: "unexpected" }
            },
            onLoadSession: ({ sessionId, events }) => {
              events.onUpdate?.(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: sentText } }, {})
              if (tailKind === "assistant-tail") {
                events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "assistant answer" } }, {})
                events.onUpdate?.(sessionId, { sessionUpdate: "tool_call", toolCallId: "replayed_tc", kind: "execute" }, {})
              }
              return {
                modes: { currentModeId: devin.defaultMode, availableModes: [{ id: devin.defaultMode, name: "Default" }] },
                configOptions: defaultConfigOptionsForRow(devin, devin.altModel),
              }
            },
            onSetConfigOption: async () => {
              configWrites += 1
              return { configOptions: [] }
            },
            onPrompt: () => {
              prompts += 1
              return { stopReason: "end_turn", text: "unexpected", thoughts: "" }
            },
          }),
        })
        cleanups.push(() => driver.close())

        for (let loadAttempt = 1; loadAttempt <= 2; loadAttempt += 1) {
          const res = await collectStream(
            (await driver.doStream(primaryCall(devin.profile, sessionID, [userMsg(sentText), userMsg("next")], stamp, { overrides: { ids: ["msg_1", "msg_2"] } }))).stream,
          )
          expect(res.errorText).toContain("ambiguous and paused")
          expect(res.errorText).toContain('phase: "accepted"')
          expect(res.parts.filter((p) => p.type === "tool-call" || p.type === "tool-result")).toEqual([])
          const stored = readSessionBindingDocument(await readGuardedBindingKey(driver, `root-bindings/${sessionID}`))
          expect(stored).toMatchObject({
            kind: "ok",
            binding: { phase: "accepted", foreignAck: null, turn: 1, consumedInputs: ["msg_1"] },
          })
          if (stored.kind === "ok" && stored.binding.kind === "owned-trajectory") {
            expect(stored.binding.recoveredAt).toBeUndefined()
          }
        }
        expect(prompts).toBe(0)
        expect(configWrites).toBe(0)
        expect(newSessions).toBe(0)
        expect(journal.filter((e) => e["event"] === "reconcile")).toHaveLength(2)
      }
    })

    test(`ADR-008 Row 2 (${startPhase}): missing, trim-only, repeated-ambiguous, mismatched echo, and resume-only preserve prior phase unchanged and pause on both loads`, async () => {
      const emptyChunks: readonly string[] = []
      const cases = [
        { name: "missing", supportsLoad: true, supportsResume: false, chunks: emptyChunks, expectedReason: "no-user-echo" },
        { name: "trim-only", supportsLoad: true, supportsResume: false, chunks: ["  exact prompt  "], expectedReason: "trim-only-echo" },
        { name: "repeated-ambiguous", supportsLoad: true, supportsResume: false, chunks: ["exact prompt", "exact prompt"], expectedReason: "ambiguous-repeated-echo" },
        { name: "mismatched", supportsLoad: true, supportsResume: false, chunks: ["other prompt"], expectedReason: "tail-mismatch" },
        { name: "resume-only", supportsLoad: false, supportsResume: true, chunks: ["exact prompt"], expectedReason: "resume-only-unproven" },
      ] as const

      for (const c of cases) {
        const cwd = `/tmp/acp71-rec-r2-${startPhase}-${c.name}-${Math.random().toString(36).slice(2)}`
        const sessionID = `ses_r2_${startPhase}_${c.name}`
        const storage = createGatedStorage()
        const devin = PLAN_16_PROVIDER_ROWS[0]!
        const stamp = simulatedNativeIds(devin.profile.provider)
        const journal: Record<string, unknown>[] = []
        let prompts = 0
        let configWrites = 0

        const seed: OwnedTrajectoryBinding = {
          kind: "owned-trajectory",
          version: 1,
          harness: "devin",
          childSessionID: sessionID,
          foreignSessionID: `fs_r2_${c.name}`,
          turn: 1,
          phase: startPhase,
          digest: "d1",
          sentText: "exact prompt",
          foreignAck: null,
          consumedInputs: ["msg_1"],
          creationAdmission: "admitted",
        }
        storage.map.set(`root-bindings/${sessionID}`, seed)

        const driver = createNativeDelegationDriver({
          profile: devin.profile,
          cwd,
          storage,
          sessionParentage: rootParentage,
          roleScope: allowAllScope,
          bridgeJournal: (entry) => journal.push(entry),
          spawnEngine: async () => { throw new Error("unused") },
          openSession: createScriptedOpenSession(devin, {
            supportsLoad: c.supportsLoad,
            supportsResume: c.supportsResume,
            onLoadSession: ({ sessionId, events }) => {
              for (const [idx, chunk] of c.chunks.entries()) {
                events.onUpdate?.(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: chunk } }, {})
                if (idx < c.chunks.length - 1) {
                  events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "mid" } }, {})
                }
              }
              return { modes: { currentModeId: devin.defaultMode, availableModes: [{ id: devin.defaultMode, name: "Default" }] } }
            },
            onSetConfigOption: async () => {
              configWrites += 1
              return { configOptions: [] }
            },
            onPrompt: () => {
              prompts += 1
              return { stopReason: "end_turn", text: "unexpected", thoughts: "" }
            },
          }),
        })
        cleanups.push(() => driver.close())

        for (let attempt = 1; attempt <= 2; attempt += 1) {
          const res = await collectStream(
            (await driver.doStream(primaryCall(devin.profile, sessionID, [userMsg("exact prompt"), userMsg("next")], stamp, { overrides: { ids: ["msg_1", "msg_2"] } }))).stream,
          )
          expect(res.errorText).toContain("ambiguous and paused")
          // Prior pending phase MUST remain strictly unchanged.
          expect(storage.map.get(`root-bindings/${sessionID}`)).toEqual(seed)
        }
        expect(prompts).toBe(0)
        expect(configWrites).toBe(0)
        expect(journal.filter((e) => e["event"] === "reconcile")).toEqual([
          expect.objectContaining({ outcome: "paused", reason: c.expectedReason, phase: startPhase }),
          expect.objectContaining({ outcome: "paused", reason: c.expectedReason, phase: startPhase }),
        ])
      }
    })
  }

  test("ADR-008 Row 3: genuine correlated same-attempt witness heals once idempotently; changed identity or failed heal stays paused; healthy settled resume works", async () => {
    const cwd = `/tmp/acp71-rec-r3-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_r3_witness"
    let failAckWrites = 3 // 2 settle attempts fail + 1st heal attempt fails, then 2nd heal succeeds.
    const storage = createGatedStorage({
      onSet: (_key, value) => {
        const read = readSessionBindingDocument(value)
        if (read.kind === "ok" && read.binding.phase === "acknowledged" && failAckWrites > 0) {
          failAckWrites -= 1
          throw new Error("transient ack persistence fault")
        }
      },
    })
    const devin = PLAN_16_PROVIDER_ROWS[0]!
    const stamp = simulatedNativeIds(devin.profile.provider)
    let promptCount = 0
    const driver = createNativeDelegationDriver({
      profile: devin.profile,
      cwd,
      storage,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(devin, {
        onPrompt: ({ sessionId, events }) => {
          promptCount += 1
          events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `turn-${promptCount}` } }, {})
          return { stopReason: "end_turn", text: `turn-${promptCount}`, thoughts: "" }
        },
      }),
    })
    cleanups.push(() => driver.close())

    // Turn 1 settles on the wire, but both ack writes fail -> durable row stays `sent`, witness retained in memory.
    const t1 = await collectStream((await driver.doStream(primaryCall(devin.profile, sessionID, [userMsg("first")], stamp, { overrides: { ids: ["msg_1"] } }))).stream)
    expect(t1.errorText).toBe("")
    expect(readSessionBindingDocument(storage.map.get(`root-bindings/${sessionID}`))).toMatchObject({
      kind: "ok",
      binding: { turn: 1, phase: "sent", foreignAck: null },
    })

    // First recovery attempt: heal write fails (3rd fault) -> pauses visibly as observed-unpersisted, zero resend!
    const failedHeal = await collectStream(
      (await driver.doStream(primaryCall(devin.profile, sessionID, [userMsg("first"), assistantMsg("turn-1"), userMsg("second")], stamp, { overrides: { ids: ["msg_1", "msg_a1", "msg_2"] } }))).stream,
    )
    expect(failedHeal.errorText).toContain("settlement observed, receipt unpersisted")
    expect(promptCount).toBe(1)

    // Second recovery attempt: storage is healthy -> witness heals turn 1 once and turn 2 runs cleanly!
    const healed = await collectStream(
      (await driver.doStream(primaryCall(devin.profile, sessionID, [userMsg("first"), assistantMsg("turn-1"), userMsg("second")], stamp, { overrides: { ids: ["msg_1", "msg_a1", "msg_2"] } }))).stream,
    )
    expect(healed.errorText).toBe("")
    expect(promptCount).toBe(2)
    const afterT2 = readSessionBindingDocument(storage.map.get(`root-bindings/${sessionID}`))
    expect(afterT2).toMatchObject({
      kind: "ok",
      binding: { turn: 2, phase: "acknowledged", foreignAck: { turn: 2, stopReason: "end_turn" } },
    })

    // Repeated direct reconcile on already genuinely settled binding is idempotent.
    const rt = runtimeForDriver(driver)!
    if (afterT2.kind === "ok" && afterT2.binding.kind === "owned-trajectory") {
      const idem = await reconcileAmbiguous(rt, afterT2.binding, `root-bindings/${sessionID}`)
      expect(idem).toEqual({ kind: "healed", binding: afterT2.binding })
    }

    // Healthy settled resume on fresh driver still works cleanly.
    await driver.close()
    const driver2 = createNativeDelegationDriver({
      profile: devin.profile,
      cwd,
      storage: storage.cloneWrapper(),
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(devin),
    })
    cleanups.push(() => driver2.close())
    const t3 = await collectStream(
      (await driver2.doStream(primaryCall(devin.profile, sessionID, [userMsg("first"), assistantMsg("turn-1"), userMsg("second"), assistantMsg("turn-2"), userMsg("third")], stamp, { overrides: { ids: ["msg_1", "msg_a1", "msg_2", "msg_a2", "msg_3"] } }))).stream,
    )
    expect(t3.errorText).toBe("")
    expect(readSessionBindingDocument(storage.map.get(`root-bindings/${sessionID}`))).toMatchObject({
      kind: "ok",
      binding: { turn: 3, phase: "acknowledged", foreignAck: { turn: 3, stopReason: "end_turn" } },
    })
  })

  test("Replacement switch fencing: canonical A survives B config refusal, cancellation, and failed promotion; only B's first owned acknowledged non-cancelled turn promotes once & archives A", async () => {
    const cwd = `/tmp/acp71-switch-fence-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_switch_fence"
    const storage = createGatedStorage()
    const devin = PLAN_16_PROVIDER_ROWS[0]!
    const agy = PLAN_16_PROVIDER_ROWS[1]!
    const stampA = simulatedNativeIds(devin.profile.provider)

    const driverA = createNativeDelegationDriver({
      profile: devin.profile,
      cwd,
      storage,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(devin),
    })
    cleanups.push(() => driverA.close())

    // Establish canonical A on Devin.
    const rA = await collectStream((await driverA.doStream(primaryCall(devin.profile, sessionID, [userMsg("turn 1 on A")], stampA, { overrides: { ids: ["msg_1"] } }))).stream)
    expect(rA.errorText).toBe("")
    const canonicalBefore = readSessionBindingDocument(storage.map.get(`root-bindings/${sessionID}`))
    expect(canonicalBefore).toMatchObject({ kind: "ok", binding: { harness: "devin", turn: 1, phase: "acknowledged" } })
    const aForeign = canonicalBefore.kind === "ok" ? canonicalBefore.binding.foreignSessionID : ""

    // Case 1: B fails configuration / model refusal -> canonical A survives untouched!
    const stampB = simulatedNativeIds(agy.profile.provider)
    const driverBRefused = createNativeDelegationDriver({
      profile: agy.profile,
      cwd,
      storage: storage.cloneWrapper(),
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(agy),
    })
    cleanups.push(() => driverBRefused.close())
    const refused = await collectStream(
      (await driverBRefused.doStream(primaryCall(agy.profile, sessionID, [userMsg("turn 1 on A"), assistantMsg("ok:devin"), userMsg("switch bad model")], stampB, {
        model: "nonexistent-model-xyz",
        overrides: { ids: ["msg_1", "msg_a1", "msg_2"] },
        history: [{ id: "msg_1", kind: "user", text: "turn 1 on A" }, { id: "msg_a1", kind: "assistant", text: "ok:devin" }, { id: "msg_2", kind: "user", text: "switch bad model" }],
      }))).stream,
    )
    expect(refused.errorText).not.toBe("")
    expect(readSessionBindingDocument(storage.map.get(`root-bindings/${sessionID}`))).toMatchObject({
      kind: "ok",
      binding: { harness: "devin", foreignSessionID: aForeign, turn: 1 },
    })

    // Case 2: B's first turn is genuinely cancelled by the host -> settles as cancelled on pending-switch and MUST NOT promote over canonical A!
    const bCancelEntered = deferred<void>()
    const bCancelRelease = deferred<void>()
    const driverBCancel = createNativeDelegationDriver({
      profile: agy.profile,
      cwd,
      storage: storage.cloneWrapper(),
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(agy, {
        onPrompt: async () => {
          bCancelEntered.resolve()
          await bCancelRelease.promise
          return { stopReason: "cancelled", text: "", thoughts: "" }
        },
        onCancel: () => {
          bCancelRelease.resolve()
        },
      }),
    })
    cleanups.push(() => driverBCancel.close())
    const bCancelAbort = new AbortController()
    const bCancelStream = (await driverBCancel.doStream(primaryCall(agy.profile, sessionID, [userMsg("turn 1 on A"), assistantMsg("ok:devin"), userMsg("cancelled B")], stampB, {
      abortSignal: bCancelAbort.signal,
      overrides: { ids: ["msg_1", "msg_a1", "msg_3"] },
      history: [{ id: "msg_1", kind: "user", text: "turn 1 on A" }, { id: "msg_a1", kind: "assistant", text: "ok:devin" }, { id: "msg_3", kind: "user", text: "cancelled B" }],
    }))).stream
    const bCancelDone = collectStream(bCancelStream)
    await bCancelEntered.promise
    bCancelAbort.abort(new Error("cancel candidate B"))
    await bCancelDone
    expect(readSessionBindingDocument(storage.map.get(`root-bindings/${sessionID}`))).toMatchObject({
      kind: "ok",
      binding: { harness: "devin", foreignSessionID: aForeign, turn: 1 },
    })

    // Case 2b: a refused reopen after cancelled Case 2 MUST discard cancelled B and keep canonical A intact (never promote cancelled B!).
    const driverBRefusedAfterCancel = createNativeDelegationDriver({
      profile: agy.profile,
      cwd,
      storage: storage.cloneWrapper(),
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(agy),
    })
    cleanups.push(() => driverBRefusedAfterCancel.close())
    const refusedAfterCancel = await collectStream(
      (await driverBRefusedAfterCancel.doStream(primaryCall(agy.profile, sessionID, [userMsg("turn 1 on A"), assistantMsg("ok:devin"), userMsg("bad after cancel")], stampB, {
        model: "nonexistent-model-xyz",
        overrides: { ids: ["msg_1", "msg_a1", "msg_3b"] },
        history: [{ id: "msg_1", kind: "user", text: "turn 1 on A" }, { id: "msg_a1", kind: "assistant", text: "ok:devin" }, { id: "msg_3b", kind: "user", text: "bad after cancel" }],
      }))).stream,
    )
    expect(refusedAfterCancel.errorText).not.toBe("")
    expect(readSessionBindingDocument(storage.map.get(`root-bindings/${sessionID}`))).toMatchObject({
      kind: "ok",
      binding: { harness: "devin", foreignSessionID: aForeign, turn: 1 },
    })

    // Case 3: B's first owned acknowledged non-cancelled turn + durable commit promotes B ONCE with turn 1 and archives A under switched-out/.
    const driverBWin = createNativeDelegationDriver({
      profile: agy.profile,
      cwd,
      storage: storage.cloneWrapper(),
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(agy),
    })
    cleanups.push(() => driverBWin.close())
    const promoted = await collectStream(
      (await driverBWin.doStream(primaryCall(agy.profile, sessionID, [userMsg("turn 1 on A"), assistantMsg("ok:devin"), userMsg("promoted B")], stampB, {
        overrides: { ids: ["msg_1", "msg_a1", "msg_4"] },
        history: [{ id: "msg_1", kind: "user", text: "turn 1 on A" }, { id: "msg_a1", kind: "assistant", text: "ok:devin" }, { id: "msg_4", kind: "user", text: "promoted B" }],
      }))).stream,
    )
    expect(promoted.errorText).toBe("")
    expect(readSessionBindingDocument(storage.map.get(`root-bindings/${sessionID}`))).toMatchObject({
      kind: "ok",
      binding: { harness: "antigravity", turn: 1, phase: "acknowledged", foreignAck: { turn: 1, stopReason: "end_turn" } },
    })
    expect(storage.map.has(`pending-switch/${sessionID}`)).toBe(false)
    expect(storage.map.has(`switched-out/${sessionID}/devin/${aForeign}`)).toBe(true)
  })

  for (const syntheticStop of ["recovered", "reconciled"] as const) {
    test(`Replacement switch fencing: synthetic "${syntheticStop}" pending-switch candidate pauses visibly instead of promoting over canonical A`, async () => {
      const cwd = `/tmp/acp71-switch-synth-${syntheticStop}-${Math.random().toString(36).slice(2)}`
      const sessionID = `ses_switch_synth_${syntheticStop}`
      const storage = createGatedStorage()
      const devin = PLAN_16_PROVIDER_ROWS[0]!
      const agy = PLAN_16_PROVIDER_ROWS[1]!
      const stampB = simulatedNativeIds(agy.profile.provider)
      let prompts = 0

      storage.map.set(`root-bindings/${sessionID}`, {
        kind: "owned-trajectory",
        version: 1,
        harness: "devin",
        childSessionID: sessionID,
        foreignSessionID: "fs_canonical_a",
        turn: 1,
        phase: "acknowledged",
        digest: "d1",
        foreignAck: { turn: 1, stopReason: "end_turn" },
        consumedInputs: ["msg_1"],
        creationAdmission: "admitted",
      })
      storage.map.set(`pending-switch/${sessionID}`, {
        kind: "owned-trajectory",
        version: 1,
        harness: "antigravity",
        childSessionID: sessionID,
        foreignSessionID: "fs_candidate_b",
        turn: 1,
        phase: "acknowledged",
        digest: "d2",
        foreignAck: { turn: 1, stopReason: syntheticStop },
        consumedInputs: ["msg_1", "msg_2"],
        creationAdmission: "admitted",
        switchPredecessor: { foreignSessionID: "fs_canonical_a", turn: 1 },
      })

      const driverB = createNativeDelegationDriver({
        profile: agy.profile,
        cwd,
        storage,
        sessionParentage: rootParentage,
        roleScope: allowAllScope,
        spawnEngine: async () => { throw new Error("unused") },
        openSession: createScriptedOpenSession(agy, {
          onPrompt: () => {
            prompts += 1
            return { stopReason: "end_turn", text: "unexpected", thoughts: "" }
          },
        }),
      })
      cleanups.push(() => driverB.close())

      const res = await collectStream(
        (await driverB.doStream(primaryCall(agy.profile, sessionID, [userMsg("turn 1 on A"), assistantMsg("ok:devin"), userMsg("next")], stampB, {
          overrides: { ids: ["msg_1", "msg_a1", "msg_3"] },
          history: [{ id: "msg_1", kind: "user", text: "turn 1 on A" }, { id: "msg_a1", kind: "assistant", text: "ok:devin" }, { id: "msg_3", kind: "user", text: "next" }],
        }))).stream,
      )
      expect(res.errorText).toContain("paused")
      expect(prompts).toBe(0)
      expect(readSessionBindingDocument(storage.map.get(`root-bindings/${sessionID}`))).toMatchObject({
        kind: "ok",
        binding: { harness: "devin", foreignSessionID: "fs_canonical_a", turn: 1 },
      })
      expect(storage.map.has(`pending-switch/${sessionID}`)).toBe(true)
    })
  }

  test("ADR-008 Row 3: cross-account settled witness with identical foreignSessionID and turn never heals a different account's ambiguous binding", async () => {
    const cwd = `/tmp/acp71-rec-acct-witness-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_r3_acct_mismatch"
    const storage = createGatedStorage()
    const devin = PLAN_16_PROVIDER_ROWS[0]!
    const key = `root-bindings/${sessionID}`
    const bindingAcctA: OwnedTrajectoryBinding = {
      kind: "owned-trajectory",
      version: 1,
      harness: "devin",
      childSessionID: sessionID,
      foreignSessionID: "fs_shared_id",
      accountId: "acct_a",
      turn: 1,
      phase: "sent",
      digest: "d1",
      sentText: "account A prompt",
      foreignAck: null,
      consumedInputs: ["msg_1"],
      creationAdmission: "admitted",
    }
    storage.map.set(key, bindingAcctA)

    const driver = createNativeDelegationDriver({
      profile: devin.profile,
      cwd,
      storage,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(devin, {
        supportsLoad: false,
        supportsResume: true,
      }),
    })
    cleanups.push(() => driver.close())

    const rt = runtimeForDriver(driver)!
    rt.settledTurns.set(sessionID, {
      ...bindingAcctA,
      accountId: "acct_b",
      phase: "acknowledged",
      foreignAck: { turn: 1, stopReason: "end_turn" },
    })

    const outcome = await reconcileAmbiguous(rt, bindingAcctA, key)
    expect(outcome).toMatchObject({ kind: "paused", phase: "sent", reason: "resume-only-unproven" })
    expect(readSessionBindingDocument(storage.map.get(key))).toMatchObject({
      kind: "ok",
      binding: { accountId: "acct_a", phase: "sent", foreignAck: null },
    })
  })

  for (const row of PLAN_16_PROVIDER_ROWS) {
    test(`ADR-008 five-provider matrix [${row.id}]: echo-only recovery stays accepted & paused across restart without settings mutation`, async () => {
      const cwd = `/tmp/acp71-rec-matrix-${row.id}-${Math.random().toString(36).slice(2)}`
      const sessionID = `ses_rec_matrix_${row.id}`
      const storage = createGatedStorage()
      const sentText = `sent on ${row.id}`
      let configWrites = 0
      let prompts = 0

      storage.map.set(`root-bindings/${sessionID}`, {
        kind: "owned-trajectory",
        version: 1,
        harness: row.profile.id,
        childSessionID: sessionID,
        foreignSessionID: `${row.id}-fs-1`,
        turn: 1,
        phase: "sent",
        digest: "d1",
        sentText,
        foreignAck: null,
        consumedInputs: ["msg_1"],
        creationAdmission: "admitted",
        creationCatalog: { source: "session/new", model: row.defaultModel },
        creationApplied: { model: row.defaultModel },
      })

      for (let restart = 1; restart <= 2; restart += 1) {
        const driver = createNativeDelegationDriver({
          profile: row.profile,
          cwd,
          storage: storage.cloneWrapper(),
          sessionParentage: rootParentage,
          roleScope: allowAllScope,
          spawnEngine: async () => { throw new Error("unused") },
          openSession: createScriptedOpenSession(row, {
            onLoadSession: ({ sessionId, events }) => {
              events.onUpdate?.(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: sentText } }, {})
              events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial reply" } }, {})
              return {
                modes: { currentModeId: row.defaultMode, availableModes: [{ id: row.defaultMode, name: row.defaultMode }] },
                configOptions: defaultConfigOptionsForRow(row, row.altModel),
              }
            },
            onSetConfigOption: async () => {
              configWrites += 1
              return { configOptions: [] }
            },
            onPrompt: () => {
              prompts += 1
              return { stopReason: "end_turn", text: "unexpected", thoughts: "" }
            },
          }),
        })
        cleanups.push(() => driver.close())

        const stamp = simulatedNativeIds(row.profile.provider)
        const res = await collectStream(
          (await driver.doStream(primaryCall(row.profile, sessionID, [userMsg(sentText), userMsg("next")], stamp, { overrides: { ids: ["msg_1", "msg_2"] } }))).stream,
        )
        expect(res.errorText).toContain("ambiguous and paused")
        expect(res.errorText).toContain('phase: "accepted"')
        expect(readSessionBindingDocument(storage.map.get(`root-bindings/${sessionID}`))).toMatchObject({
          kind: "ok",
          binding: { harness: row.profile.id, phase: "accepted", foreignAck: null, turn: 1 },
        })
        await driver.close()
      }
      expect(configWrites).toBe(0)
      expect(prompts).toBe(0)
    })
  }
})
