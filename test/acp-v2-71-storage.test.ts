import { afterEach, describe, expect, test } from "bun:test"
import { createNativeDelegationDriver, readGuardedBindingKey } from "../src/opencode/provider-adapter"
import type { OwnedTrajectoryBinding } from "../src/opencode/provider-types"
import { readSessionBindingDocument } from "../src/opencode/runtime/binding-format"
import {
  persistBinding,
  promotePendingSwitchBinding,
  readBindingKey,
  StorageDurabilityUncertainError,
} from "../src/opencode/runtime/binding-storage"
import { withStorageKeysLock } from "../src/opencode/runtime/binding-write-queue"
import { bridgePermission, cancelTurnPermissions } from "../src/opencode/runtime/permission-requests"
import { fsAssertFor, releaseFsWaiters } from "../src/opencode/runtime/permissions-fs"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import {
  assistantMsg,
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

const allowAllScope = async () => ({
  kind: "resolved" as const,
  agent: "build",
  rules: [{ action: "*", resource: "*", effect: "allow" as const }],
  complete: true,
})

const makeBinding = (
  harness: string,
  childSessionID: string,
  foreignSessionID: string,
  turn: number,
  phase: OwnedTrajectoryBinding["phase"] = "acknowledged",
): OwnedTrajectoryBinding => ({
  kind: "owned-trajectory",
  version: 1,
  harness,
  childSessionID,
  foreignSessionID,
  turn,
  phase,
  digest: `digest-${harness}-${turn}`,
  foreignAck: phase === "acknowledged" ? { turn, stopReason: "end_turn" } : null,
  consumedInputs: [`msg_${turn}`],
})

describe("ACP-V2-71 S2 & S3: Storage queue barrier, uncertain durability, scoped cleanup, and admission fencing", () => {
  test("S2: same-key writes/reads/pending-switches serialize across independent drivers & reloads while second key progresses independently", async () => {
    const cwd = `/tmp/acp71-s2-queue-${Math.random().toString(36).slice(2)}`
    const blockK1 = deferred<void>()
    const enteredK1 = deferred<void>()
    const order: string[] = []
    let blockNextK1 = true

    const storage = createGatedStorage({
      onSet: async (key) => {
        if (key === "root-bindings/ses_k1" && blockNextK1) {
          blockNextK1 = false
          order.push("A:set-entered")
          enteredK1.resolve()
          await blockK1.promise
          order.push("A:set-released")
        }
      },
    })
    const wrapperB = storage.cloneWrapper()

    const devin = PLAN_16_PROVIDER_ROWS[0]!
    const agy = PLAN_16_PROVIDER_ROWS[1]!
    const driverA = createNativeDelegationDriver({
      profile: devin.profile,
      cwd,
      storage,
      sessionParentage: rootParentage,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(devin),
    })
    const driverB = createNativeDelegationDriver({
      profile: agy.profile,
      cwd,
      storage: wrapperB,
      sessionParentage: rootParentage,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(agy),
    })
    cleanups.push(() => driverA.close(), () => driverB.close())

    const rtA = runtimeForDriver(driverA)!
    const rtB = runtimeForDriver(driverB)!

    // A enters storage.set on ses_k1 and blocks inside the write.
    const writeA = persistBinding(rtA, "root-bindings/ses_k1", makeBinding("devin", "ses_k1", "fs_a", 1))
    await enteredK1.promise

    // B's guarded read on ses_k1 joins the barrier and MUST wait for A.
    let readBResolved = false
    const readB = readGuardedBindingKey(driverB, "root-bindings/ses_k1").then((val) => {
      readBResolved = true
      order.push("B:read-done")
      return val
    })
    // B's write on ses_k2 uses an independent key and MUST progress immediately while ses_k1 is blocked.
    await persistBinding(rtB, "root-bindings/ses_k2", makeBinding("antigravity", "ses_k2", "fs_k2", 1))
    order.push("B:k2-done")
    expect(readBResolved).toBe(false)

    // Hot-reload (driverC sharing the same lockScope) queues behind A and B cleanly.
    const driverC = createNativeDelegationDriver({
      profile: devin.profile,
      cwd,
      storage: storage.cloneWrapper(),
      sessionParentage: rootParentage,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(devin),
    })
    cleanups.push(() => driverC.close())
    const readC = readBindingKey(runtimeForDriver(driverC)!, "root-bindings/ses_k1").then((val) => {
      order.push("C:read-done")
      return val
    })

    blockK1.resolve()
    await writeA
    const seenB = readSessionBindingDocument(await readB)
    const seenC = readSessionBindingDocument(await readC)
    expect(seenB).toMatchObject({ kind: "ok", binding: { foreignSessionID: "fs_a", harness: "devin" } })
    expect(seenC).toMatchObject({ kind: "ok", binding: { foreignSessionID: "fs_a", harness: "devin" } })
    expect(order).toEqual(["A:set-entered", "B:k2-done", "A:set-released", "B:read-done", "C:read-done"])

    // A rejected write frees the queue cleanly so the next owner succeeds.
    let failOnce = true
    const faultStorage = storage.cloneWrapper({
      onSet: () => {
        if (failOnce) {
          failOnce = false
          throw new Error("transient storage write failure")
        }
      },
    })
    const driverFault = createNativeDelegationDriver({
      profile: devin.profile,
      cwd,
      storage: faultStorage,
      sessionParentage: rootParentage,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(devin),
    })
    cleanups.push(() => driverFault.close())
    await expect(
      persistBinding(runtimeForDriver(driverFault)!, "root-bindings/ses_k1", makeBinding("devin", "ses_k1", "fs_a", 2)),
    ).rejects.toThrow("transient storage write failure")
    await persistBinding(rtB, "root-bindings/ses_k1", makeBinding("antigravity", "ses_k1", "fs_b_after_fault", 1))
    expect(readSessionBindingDocument(storage.map.get("root-bindings/ses_k1"))).toMatchObject({
      kind: "ok",
      binding: { harness: "antigravity", foreignSessionID: "fs_b_after_fault" },
    })
  })

  test("S2: concurrent reversed multi-key acquisitions acquire strictly in lexical order with zero deadlock", async () => {
    const cwd = `/tmp/acp71-s2-order-${Math.random().toString(36).slice(2)}`
    const storage = createGatedStorage()
    const events: string[] = []
    const holdFirst = deferred<void>()
    const enteredFirst = deferred<void>()

    const keysForward = [
      "bindings/ses_multi",
      "pending-switch/ses_multi",
      "root-bindings/ses_multi",
      "switched-out/ses_multi/devin/fs_1",
    ]
    const keysReversed = [...keysForward].reverse()

    const lockA = withStorageKeysLock(storage, cwd, keysReversed, async () => {
      events.push("A:enter")
      enteredFirst.resolve()
      await holdFirst.promise
      events.push("A:exit")
    })
    await enteredFirst.promise
    const lockB = withStorageKeysLock(storage, cwd, keysForward, async () => {
      events.push("B:enter")
      events.push("B:exit")
    })
    holdFirst.resolve()
    await Promise.all([lockA, lockB])
    expect(events).toEqual(["A:enter", "A:exit", "B:enter", "B:exit"])
  })

  test("S2: failed predecessor repair after lost-authority promotion latches uncertainDurability across reload & fresh driver until verified reconciliation", async () => {
    const cwd = `/tmp/acp71-s2-uncertain-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_uncertain_1"
    const canonicalKey = `root-bindings/${sessionID}`
    const pendingKey = `pending-switch/${sessionID}`
    const setEntered = deferred<void>()
    const setRelease = deferred<void>()
    let failRepair = true
    let canonicalWrites = 0

    const storage = createGatedStorage({
      onSet: async (key) => {
        if (key === canonicalKey) {
          canonicalWrites += 1
          if (canonicalWrites === 1) {
            setEntered.resolve()
            await setRelease.promise
            return
          }
          if (canonicalWrites === 2 && failRepair) {
            throw new Error("disk full during predecessor repair")
          }
        }
      },
    })
    const priorDevin = makeBinding("devin", sessionID, "fs_devin_orig", 1)
    const pendingAgy: OwnedTrajectoryBinding = {
      ...makeBinding("antigravity", sessionID, "fs_agy_cand", 1),
      switchPredecessor: { foreignSessionID: "fs_devin_orig", turn: 1 },
    }
    storage.map.set(canonicalKey, priorDevin)
    storage.map.set(pendingKey, pendingAgy)

    const agyRow = PLAN_16_PROVIDER_ROWS[1]!
    const devinRow = PLAN_16_PROVIDER_ROWS[0]!
    const driverAgy = createNativeDelegationDriver({
      profile: agyRow.profile,
      cwd,
      storage,
      sessionParentage: rootParentage,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(agyRow),
    })
    cleanups.push(() => driverAgy.close())

    let stillOwns = true
    const promotePromise = promotePendingSwitchBinding(runtimeForDriver(driverAgy)!, {
      canonicalKey,
      pendingSwitchKey: pendingKey,
      candidate: pendingAgy,
      expectedPredecessor: { foreignSessionID: "fs_devin_orig", turn: 1 },
      checkAuthority: () => stillOwns,
      turnKey: { sessionID, generation: 1, turnId: "t1" },
    })

    await setEntered.promise
    // Authority is revoked while canonical storage.set is in flight; repair then fails.
    stillOwns = false
    setRelease.resolve()
    await expect(promotePromise).rejects.toBeInstanceOf(StorageDurabilityUncertainError)

    // pending-switch/<id> remains intact and an independent fresh driver sees a pause, never the uncertain promotion or a replacement mint.
    expect(storage.map.has(pendingKey)).toBe(true)
    let freshDriverMints = 0
    const driverFresh = createNativeDelegationDriver({
      profile: devinRow.profile,
      cwd,
      storage: storage.cloneWrapper(),
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(devinRow, {
        onNewSession: () => {
          freshDriverMints += 1
          return { sessionId: "unexpected-mint" }
        },
      }),
    })
    cleanups.push(() => driverFresh.close())

    await expect(readGuardedBindingKey(driverFresh, canonicalKey)).rejects.toBeInstanceOf(StorageDurabilityUncertainError)
    const paused = await collectStream(
      (await driverFresh.doStream(primaryCall(devinRow.profile, sessionID, [userMsg("blocked while uncertain")]))).stream,
    )
    expect(paused.errorText).toContain("uncertain")
    expect(freshDriverMints).toBe(0)
    expect(storage.map.has(pendingKey)).toBe(true)

    // Verified under-lock reconciliation restores predecessor, clears latch, and re-enables guarded reads.
    failRepair = false
    const repaired = await driverFresh.reconcileStorageDurability?.(sessionID)
    expect(repaired).toBe(true)
    const restored = readSessionBindingDocument(await readGuardedBindingKey(driverFresh, canonicalKey))
    expect(restored).toMatchObject({ kind: "ok", binding: { harness: "devin", foreignSessionID: "fs_devin_orig" } })
  })

  test("S2: late cleanup for turn A cannot reject successor B's permission ask or FS waiter sharing the same foreign/native/tool IDs", async () => {
    const cwd = `/tmp/acp71-s2-cleanup-${Math.random().toString(36).slice(2)}`
    const storage = createGatedStorage()
    const devinRow = PLAN_16_PROVIDER_ROWS[0]!
    const driver = createNativeDelegationDriver({
      profile: devinRow.profile,
      cwd,
      storage,
      sessionParentage: rootParentage,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "shell", resource: "*", effect: "ask" }],
        complete: true,
      }),
      permissionBridge: {
        ask: async () => new Promise(() => {}),
      },
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(devinRow),
    })
    cleanups.push(() => driver.close())
    const rt = runtimeForDriver(driver)!
    const sessionID = "ses_shared_ids"
    const foreignID = "fs_reused_1"

    // Register B's active turn (generation 2, turnId "turn_B") with an open permission ask & FS waiter.
    const bAbort = new AbortController()
    rt.foreignToChild.setFor(undefined, foreignID, sessionID)
    rt.actingAgents.set(sessionID, "build")
    rt.activeForeignTurns.setFor(undefined, foreignID, {
      nativeSessionID: sessionID,
      agent: "build",
      cwd,
      turnId: "turn_B",
      signal: bAbort.signal,
      source: { type: "tool", messageID: "msg_b", id: "turn_B" },
      settled: Promise.resolve(),
    })
    rt.activeOwnershipTurns.setFor(undefined, foreignID, {
      childSessionID: sessionID,
      turnId: "turn_B",
      generation: 2,
      signal: bAbort.signal,
    })

    let bAskSettled = false
    const bAskPromise = bridgePermission(rt, {
      sessionId: foreignID,
      toolCall: { toolCallId: "tc_reused_1", kind: "execute", title: "run cmd" },
      options: [
        { optionId: "allow_once", name: "Allow", kind: "allow_once" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ],
    }, undefined, true).then((r) => {
      bAskSettled = true
      return r
    })

    // Hold B's FS permission ask open via a custom permissionBridge waiter.
    const fsAskEntered = deferred<void>()
    const fsAskRelease = deferred<{ kind: "decided"; id: string; effect: "allow"; reply: "once"; source: "user" }>()
    const fsDriver = createNativeDelegationDriver({
      profile: devinRow.profile,
      cwd,
      storage: createGatedStorage(),
      sessionParentage: rootParentage,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "read", resource: "*", effect: "ask" }],
        complete: true,
      }),
      permissionBridge: {
        ask: async () => {
          fsAskEntered.resolve()
          return await fsAskRelease.promise
        },
      },
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(devinRow),
    })
    cleanups.push(() => fsDriver.close())
    const fsRt = runtimeForDriver(fsDriver)!
    fsRt.activeForeignTurns.setFor(undefined, foreignID, {
      nativeSessionID: sessionID,
      agent: "build",
      cwd,
      turnId: "turn_B",
      signal: bAbort.signal,
      source: { type: "tool", messageID: "msg_b", id: "turn_B" },
      settled: Promise.resolve(),
    })
    fsRt.activeOwnershipTurns.setFor(undefined, foreignID, {
      childSessionID: sessionID,
      turnId: "turn_B",
      generation: 2,
      signal: bAbort.signal,
    })

    let fsSettled = false
    const fsReadPromise = fsAssertFor(fsRt, "read", undefined, true)({
      sessionID,
      agent: "build",
      action: "read",
      resources: ["README.md"],
      metadata: { filepath: `${cwd}/README.md` },
    }).then(
      () => { fsSettled = true },
      () => { fsSettled = true },
    )
    await fsAskEntered.promise

    // Now fire A's stale cleanup (generation 1, turnId "turn_A") on the SAME foreignID/sessionID.
    cancelTurnPermissions(rt, foreignID, sessionID, "turn_A", { accountId: undefined, scoped: true, turnGeneration: 1 })
    releaseFsWaiters(fsRt, sessionID, { foreignSessionID: foreignID, accountId: undefined, scoped: true, turnId: "turn_A", turnGeneration: 1 })
    await Promise.resolve()

    // Neither B's permission ask nor B's FS waiter may be cancelled by A's stale generation/turn cleanup!
    expect(bAskSettled).toBe(false)
    expect(fsSettled).toBe(false)

    // Cleaning up B's OWN generation cancels both cleanly.
    cancelTurnPermissions(rt, foreignID, sessionID, "turn_B", { accountId: undefined, scoped: true, turnGeneration: 2 })
    releaseFsWaiters(fsRt, sessionID, { foreignSessionID: foreignID, accountId: undefined, scoped: true, turnId: "turn_B", turnGeneration: 2 })
    expect(await bAskPromise).toEqual({ outcome: "cancelled" })
    fsAskRelease.resolve({ kind: "decided", id: "fs_ask", effect: "allow", reply: "once", source: "user" })
    await fsReadPromise
    expect(fsSettled).toBe(true)
  })

  test("S3: stalled sent write past admission timeout never consumes served input, calls beginTurn/prompt, or overwrites successor B; timely path still commits once", async () => {
    const cwd = `/tmp/acp71-s3-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_s3_timeout"
    const sentEntered = deferred<void>()
    const sentRelease = deferred<void>()
    let stallFirstSent = true
    const aPrompts: string[] = []
    let aServedConsumed = 0

    const storage = createGatedStorage({
      onSet: async (key, value) => {
        const read = readSessionBindingDocument(value)
        if (stallFirstSent && key === `root-bindings/${sessionID}` && read.kind === "ok" && read.binding.phase === "sent") {
          stallFirstSent = false
          sentEntered.resolve()
          await sentRelease.promise
        }
      },
    })

    const devinRow = PLAN_16_PROVIDER_ROWS[0]!
    const agyRow = PLAN_16_PROVIDER_ROWS[1]!
    const driverA = createNativeDelegationDriver({
      profile: devinRow.profile,
      cwd,
      storage,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      servedCalls: () => ({
        matched: [],
        consume: () => {
          aServedConsumed += 1
        },
      }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(devinRow, {
        onPrompt: ({ content }) => {
          aPrompts.push(content)
          return { stopReason: "end_turn", text: "stale-A", thoughts: "" }
        },
      }),
    })
    const driverB = createNativeDelegationDriver({
      profile: agyRow.profile,
      cwd,
      storage: storage.cloneWrapper(),
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(agyRow, {
        onPrompt: ({ sessionId, events }) => {
          events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "winner-B" } }, {})
          return { stopReason: "end_turn", text: "winner-B", thoughts: "" }
        },
      }),
    })
    cleanups.push(() => driverA.close(), () => driverB.close())

    // Start A and hold A inside its `sent` storage.set.
    const aStream = (await driverA.doStream(primaryCall(devinRow.profile, sessionID, [userMsg("task from A")]))).stream
    const aCollected = collectStream(aStream)
    await sentEntered.promise

    // Timeout A's admission past deadline via the bounded admission preempter, then claim & run B on another Harness.
    await runtimeForDriver(driverA)!.admissionPreempters.get(sessionID)?.({ forceTimeoutError: new Error("admission timeout deadline") })
    const bStream = (await driverB.doStream(primaryCall(agyRow.profile, sessionID, [userMsg("task from B")], undefined, {
      overrides: { ids: ["msg_b1"] },
      history: [{ id: "msg_b1", kind: "user", text: "task from B" }],
    }))).stream
    const bCollected = collectStream(bStream)

    // Release A's stalled storage.set: A rolls back its lost-authority sent write under lock before releasing to B.
    sentRelease.resolve()
    const [aResult, bResult] = await Promise.all([aCollected, bCollected])
    expect(aResult.errorText).toContain("admission timeout deadline")
    expect(bResult.errorText).toBe("")
    expect(bResult.text).toContain("winner-B")
    expect(aPrompts).toEqual([])
    expect(aServedConsumed).toBe(0)

    // Reopen from KV: B's binding and cursor survived untouched by A.
    const finalBinding = readSessionBindingDocument(await readGuardedBindingKey(driverB, `root-bindings/${sessionID}`))
    expect(finalBinding).toMatchObject({
      kind: "ok",
      binding: { harness: "antigravity", phase: "acknowledged", turn: 1, foreignAck: { turn: 1, stopReason: "end_turn" } },
    })

    // Positive timely path on fresh session commits once cleanly.
    let timelyConsumed = 0
    const driverTimely = createNativeDelegationDriver({
      profile: devinRow.profile,
      cwd,
      storage: createGatedStorage(),
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      servedCalls: () => ({ matched: [], consume: () => { timelyConsumed += 1 } }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(devinRow),
    })
    cleanups.push(() => driverTimely.close())
    const timely = await collectStream(
      (await driverTimely.doStream(primaryCall(devinRow.profile, "ses_s3_timely", [userMsg("timely task")]))).stream,
    )
    expect(timely.errorText).toBe("")
    expect(timelyConsumed).toBe(1)
  })

  for (const row of PLAN_16_PROVIDER_ROWS) {
    test(`S2 five-provider matrix [${row.id}]: guarded storage barrier preserves successor binding across reload and fresh driver`, async () => {
      const cwd = `/tmp/acp71-s2-matrix-${row.id}-${Math.random().toString(36).slice(2)}`
      const sessionID = `ses_matrix_${row.id}`
      const storage = createGatedStorage()
      const stamp = simulatedNativeIds(row.profile.provider)

      const driver1 = createNativeDelegationDriver({
        profile: row.profile,
        cwd,
        storage,
        sessionParentage: rootParentage,
        roleScope: allowAllScope,
        spawnEngine: async () => { throw new Error("unused") },
        openSession: createScriptedOpenSession(row),
      })
      cleanups.push(() => driver1.close())

      const r1 = await collectStream((await driver1.doStream(primaryCall(row.profile, sessionID, [userMsg("turn 1")], stamp))).stream)
      expect(r1.errorText).toBe("")
      const b1 = readSessionBindingDocument(await readGuardedBindingKey(driver1, `root-bindings/${sessionID}`))
      expect(b1).toMatchObject({
        kind: "ok",
        binding: { harness: row.profile.id, turn: 1, phase: "acknowledged", foreignAck: { turn: 1, stopReason: "end_turn" } },
      })

      // Fresh driver sharing the same physical store continues cleanly through the guarded read barrier.
      await driver1.close()
      const driver2 = createNativeDelegationDriver({
        profile: row.profile,
        cwd,
        storage: storage.cloneWrapper(),
        sessionParentage: rootParentage,
        roleScope: allowAllScope,
        spawnEngine: async () => { throw new Error("unused") },
        openSession: createScriptedOpenSession(row),
      })
      cleanups.push(() => driver2.close())
      const r2 = await collectStream(
        (await driver2.doStream(primaryCall(row.profile, sessionID, [userMsg("turn 1"), assistantMsg(`ok:${row.id}`), userMsg("turn 2")], stamp))).stream,
      )
      expect(r2.errorText).toBe("")
      const b2 = readSessionBindingDocument(await readGuardedBindingKey(driver2, `root-bindings/${sessionID}`))
      expect(b2).toMatchObject({
        kind: "ok",
        binding: { harness: row.profile.id, turn: 2, phase: "acknowledged", foreignAck: { turn: 2, stopReason: "end_turn" } },
      })
    })
  }
})
