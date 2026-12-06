import { describe, expect, test } from "bun:test"
import { createDispatchCell } from "../src/delegation/dispatch-cell"
import { handleChildSteerPrompt, type ChildSteerPromptEvent } from "../src/delegation/native-registration"
import { createNativeDelegationDriver } from "../src/opencode/provider-adapter"
import type { NativeDelegationDriver, NativeDelegationStore } from "../src/opencode/provider-adapter"
import { createSessionOwnershipRegistry } from "../src/opencode/runtime/session-ownership"
import { devinProfile } from "../src/harness-profile"
import { SteerSettlementAmbiguousError } from "../src/opencode/steer-admission"
import { pluginHostDouble } from "./support/plugin-host"

const CHILD = "ses_child000000000000000042"

const sessionHostWithGet = (
  getImpl: (input: { readonly sessionID: string }) => Promise<Record<string, unknown>>,
) => {
  const host = pluginHostDouble()
  Reflect.set(host.context.session, "get", getImpl)
  return host.context
}

const memoryStore = (): NativeDelegationStore & { readonly data: Map<string, unknown> } => {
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

const driverWith = (store: NativeDelegationStore): NativeDelegationDriver =>
  createNativeDelegationDriver({
    profile: devinProfile,
    cwd: process.cwd(),
    storage: store,
    spawnEngine: async () => {
      throw new Error("the steer seams must not spawn an engine")
    },
  })

describe("ADR-016B exception-free prompt hook & SessionOwnershipRegistry", () => {
  test("handleChildSteerPrompt never throws on unbound/corrupt sessions and keeps idle steers intact", async () => {
    const store = memoryStore()
    store.data.set(`bindings/${CHILD}`, { version: 99, junk: true })
    const driver = driverWith(store)
    const cell = createDispatchCell(devinProfile.provider, devinProfile.sentinelModel)
    const registry = createSessionOwnershipRegistry()

    const ctx = sessionHostWithGet(async ({ sessionID }) => ({
      id: sessionID,
      model: { providerID: "devin", id: "swe-2-high", variant: "high" },
    }))

    const idleEvent: ChildSteerPromptEvent = { sessionID: CHILD, delivery: "steer", prompt: { text: "idle" } }
    await expect(
      handleChildSteerPrompt(ctx, idleEvent, [{ profile: devinProfile, cell, driver }], registry),
    ).resolves.toBeUndefined()
    expect(idleEvent.delivery).toBe("steer")
  })

  test("active turn or foreignExecuted replay downgrades diverging steer to queue without throwing", async () => {
    const driver = driverWith(memoryStore())
    const cell = createDispatchCell(devinProfile.provider, devinProfile.sentinelModel)
    const registry = createSessionOwnershipRegistry()

    registry.beginTurn({
      sessionID: CHILD,
      harness: "devin",
      turnId: "turn_1",
      transportRef: "swe-2-high#high",
      modeAgent: "build",
      startedAt: Date.now(),
    })

    const divergingVariant: ChildSteerPromptEvent = { sessionID: CHILD, delivery: "steer", prompt: { text: "switch" } }
    await handleChildSteerPrompt(
      sessionHostWithGet(async () => ({
        id: CHILD,
        model: { providerID: "devin", id: "swe-2-high", variant: "low" },
      })),
      divergingVariant,
      [{ profile: devinProfile, cell, driver }],
      registry,
    )
    expect(divergingVariant.delivery).toBe("queue")

    registry.endTurn(CHILD, "devin", "turn_1")
    registry.setForeignExecuted(CHILD, "ses_fsub_1", true)
    const fsubEvent: ChildSteerPromptEvent = { sessionID: CHILD, delivery: "steer", prompt: { text: "fsub" } }
    await handleChildSteerPrompt(
      sessionHostWithGet(async () => ({ id: CHILD, model: { providerID: "devin", id: "swe-2-high" } })),
      fsubEvent,
      [{ profile: devinProfile, cell, driver }],
      registry,
    )
    expect(fsubEvent.delivery).toBe("queue")
  })
})

describe("preemptTurn", () => {
  test("an idle child has no live foreign turn, so preempt settles inertly", async () => {
    const driver = driverWith(memoryStore())
    await expect(driver.preemptTurn?.(CHILD)).resolves.toBeUndefined()
  })
})

describe("SteerSettlementAmbiguousError", () => {
  test("names the child and the deadline for the caller-visible outcome", () => {
    const error = new SteerSettlementAmbiguousError("ses_child-1", 300)
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe("SteerSettlementAmbiguousError")
    expect(error.childSessionID).toBe("ses_child-1")
    expect(error.message).toContain("ses_child-1")
    expect(error.message).toContain("300ms")
    expect(error.message).toContain("settlement-ambiguous")
  })
})
