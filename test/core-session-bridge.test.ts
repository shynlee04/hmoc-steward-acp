import { afterEach, describe, expect, test } from "bun:test"
import { isCanonicalSessionUpdate } from "../src/protocol/canonical"
import type { CanonicalSessionUpdate } from "../src/protocol/canonical"
import { createSessionBridge } from "../src/core/session-bridge"
import type { CanonicalSessionClient, SessionBridgeResult } from "../src/core/session-bridge"
import { openScriptedV1Peer, openSdkV2Peer } from "./support/canonical-peer"
import type { CanonicalPeer } from "./support/canonical-peer"

const peers: CanonicalPeer[] = []

afterEach(async () => {
  for (const peer of peers.splice(0)) await peer.close()
})

const factories = [
  { label: "SDK v2 Preview", wire: 2, open: () => openSdkV2Peer() },
  { label: "scripted v1", wire: 1, open: () => openScriptedV1Peer() },
] as const

const clientOf = (peer: CanonicalPeer): CanonicalSessionClient => ({
  newSession: (request) => peer.newSession(request.cwd),
  resumeSession: (request) => peer.resumeSession(request),
  prompt: async (request) => {
    const receipt = await peer.prompt(request)
    return receipt.kind === "inserted" ? receipt : { kind: "dispatched" }
  },
  nextUpdate: (sessionId) => peer.nextUpdate(sessionId),
  settleTurn: (sessionId) => peer.settleTurn(sessionId),
  cancelSession: (sessionId) => peer.cancelSession(sessionId),
  setConfigOption: (request) => peer.setConfigOption(request.sessionId, request.configId, request.value),
  close: () => peer.close(),
})

const valueOf = <T>(result: SessionBridgeResult<T>): T => {
  if (result.kind === "refused") throw new Error(`bridge refused: ${result.failure.kind}`)
  return result.value
}

const textOf = (update: CanonicalSessionUpdate): string | undefined => {
  if (!isCanonicalSessionUpdate(update, "agent_message_chunk")) return undefined
  return update.content.type === "text" && typeof update.content.text === "string" ? update.content.text : undefined
}

const waitForText = async (
  bridge: ReturnType<typeof createSessionBridge>,
  hostSessionId: string,
  expected: string,
): Promise<void> => {
  for (let index = 0; index < 40; index += 1) {
    const update = valueOf(await bridge.nextUpdate(hostSessionId))
    if (textOf(update)?.includes(expected)) return
  }
  throw new Error(`update ${expected} was not projected`)
}

for (const factory of factories) {
  describe(`session bridge — ${factory.label}`, () => {
    test("claims one turn, projects updates, and settles only after the peer outcome", async () => {
      const peer = await factory.open()
      peers.push(peer)
      const projected: string[] = []
      const bridge = createSessionBridge({
        client: clientOf(peer),
        authorize: async () => ({ kind: "allowed" }),
        onUpdate: ({ update }) => {
          const text = textOf(update)
          if (text !== undefined) projected.push(text)
        },
      })
      const cwd = process.cwd()
      const session = valueOf(await bridge.newSession({ hostSessionId: "host1", cwd, request: { cwd } }))
      const request = { sessionId: session.sessionId, prompt: [{ type: "text" as const, text: "bridge-hello" }] }
      expect(valueOf(await bridge.prompt({ hostSessionId: "host1", cwd, request })).kind).toBe(factory.wire === 2 ? "inserted" : "dispatched")
      expect(await bridge.prompt({ hostSessionId: "host1", cwd, request })).toEqual({
        kind: "refused",
        failure: { kind: "turn-busy", sessionId: session.sessionId },
      })
      await waitForText(bridge, "host1", "bridge-hello")
      expect(valueOf(await bridge.settleTurn("host1"))).toEqual({ state: "idle", stopReason: "end_turn" })
      expect(projected.join("")).toContain("bridge-hello")
    }, 15_000)

    test("resume preserves identity but its snapshot is not a turn settlement", async () => {
      const peer = await factory.open()
      peers.push(peer)
      const bridge = createSessionBridge({ client: clientOf(peer), authorize: async () => ({ kind: "allowed" }) })
      const cwd = process.cwd()
      const session = valueOf(await bridge.newSession({ hostSessionId: "host1", cwd, request: { cwd } }))
      expect(valueOf(await bridge.resumeSession({ hostSessionId: "host1", cwd, request: { sessionId: session.sessionId, cwd } })).configOptions).toBeDefined()
      expect(await bridge.settleTurn("host1")).toEqual({
        kind: "refused",
        failure: { kind: "no-active-turn", sessionId: session.sessionId },
      })
      expect(await bridge.resumeSession({ hostSessionId: "host1", cwd, request: { sessionId: "missing", cwd } })).toEqual({
        kind: "refused",
        failure: { kind: "session-mismatch", expected: session.sessionId, received: "missing" },
      })
    }, 15_000)

    test("cancellation reaches the peer and the turn settles cancelled", async () => {
      const peer = await factory.open()
      peers.push(peer)
      const bridge = createSessionBridge({ client: clientOf(peer), authorize: async () => ({ kind: "allowed" }) })
      const cwd = process.cwd()
      const session = valueOf(await bridge.newSession({ hostSessionId: "host1", cwd, request: { cwd } }))
      await bridge.prompt({ hostSessionId: "host1", cwd, request: { sessionId: session.sessionId, prompt: [{ type: "text", text: "canonical-slow" }] } })
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(valueOf(await bridge.cancelSession({ hostSessionId: "host1", cwd, foreignSessionId: session.sessionId }))).toBeUndefined()
      expect(valueOf(await bridge.settleTurn("host1"))).toEqual({ state: "idle", stopReason: "cancelled" })
    }, 15_000)

    test("an unreadable host association refuses before session creation", async () => {
      const peer = await factory.open()
      peers.push(peer)
      const bridge = createSessionBridge({
        client: clientOf(peer),
        authorize: async () => ({ kind: "refused", reason: "session row unreadable" }),
      })
      expect(await bridge.newSession({ hostSessionId: "host1", cwd: process.cwd(), request: { cwd: process.cwd() } })).toEqual({
        kind: "refused",
        failure: { kind: "unauthorized", reason: "session row unreadable" },
      })
      expect(peer.methods()).not.toContain("session/new")
    })

    test("cold-restart resume binds an existing foreign session while blocking cross-host hijack, and supports unbind/rebind", async () => {
      const peer = await factory.open()
      peers.push(peer)
      const client = clientOf(peer)
      const cwd = process.cwd()
      const bridge1 = createSessionBridge({ client, authorize: async () => ({ kind: "allowed" }) })
      const session = valueOf(await bridge1.newSession({ hostSessionId: "host1", cwd, request: { cwd } }))

      // Simulate cold restart on a fresh bridge with empty in-memory sessions map
      const bridge2 = createSessionBridge({ client, authorize: async () => ({ kind: "allowed" }) })
      expect(valueOf(await bridge2.resumeSession({ hostSessionId: "host1", cwd, request: { sessionId: session.sessionId, cwd } })).configOptions).toBeDefined()
      // Another host cannot hijack the same foreign session
      expect(await bridge2.resumeSession({ hostSessionId: "host2", cwd, request: { sessionId: session.sessionId, cwd } })).toEqual({
        kind: "refused",
        failure: { kind: "session-mismatch", expected: "host1", received: "host2" },
      })
      // Rebind promotes a pending key onto the canonical host key
      bridge2.rebind("host1", "host-promoted")
      expect(valueOf(await bridge2.resumeSession({ hostSessionId: "host-promoted", cwd, request: { sessionId: session.sessionId, cwd } })).configOptions).toBeDefined()
      // Unbind with mismatched expectedForeignSessionId is a no-op; matching unbind clears the entry
      bridge2.unbind("host-promoted", "other-foreign")
      expect(await bridge2.resumeSession({ hostSessionId: "host2", cwd, request: { sessionId: session.sessionId, cwd } })).toEqual({
        kind: "refused",
        failure: { kind: "session-mismatch", expected: "host-promoted", received: "host2" },
      })
      bridge2.unbind("host-promoted", session.sessionId)
      expect(valueOf(await bridge2.resumeSession({ hostSessionId: "host2", cwd, request: { sessionId: session.sessionId, cwd } })).configOptions).toBeDefined()
    }, 15_000)
  })
}

describe("session bridge — settlement failure cleanup", () => {
  test("a failed settleTurn clears the active turn so subsequent prompts are not wedged in turn-busy and preserves cause", async () => {
    let settleCalls = 0
    const rootCause = new Error("transport dropped during turn")
    const client: CanonicalSessionClient = {
      newSession: async () => ({ sessionId: "foreign-1" }),
      resumeSession: async () => ({}),
      prompt: async () => ({ kind: "dispatched" }),
      nextUpdate: async () => { throw new Error("unused") },
      settleTurn: async () => {
        settleCalls += 1
        if (settleCalls === 1) throw rootCause
        return { state: "idle", stopReason: "end_turn" }
      },
      cancelSession: async () => {},
      setConfigOption: async () => [],
      close: async () => {},
    }
    const bridge = createSessionBridge({ client, authorize: async () => ({ kind: "allowed" }) })
    const cwd = process.cwd()
    valueOf(await bridge.newSession({ hostSessionId: "host1", cwd, request: { cwd } }))
    valueOf(await bridge.prompt({ hostSessionId: "host1", cwd, request: { sessionId: "foreign-1", prompt: [{ type: "text", text: "turn 1" }] } }))
    const failed = await bridge.settleTurn("host1")
    expect(failed.kind).toBe("refused")
    if (failed.kind === "refused" && failed.failure.kind === "transport") {
      expect(failed.failure.cause).toBe(rootCause)
    } else {
      throw new Error("expected transport refusal with cause")
    }
    // Second prompt must not refuse with turn-busy
    valueOf(await bridge.prompt({ hostSessionId: "host1", cwd, request: { sessionId: "foreign-1", prompt: [{ type: "text", text: "turn 2" }] } }))
    expect(valueOf(await bridge.settleTurn("host1"))).toEqual({ state: "idle", stopReason: "end_turn" })
  })
})
