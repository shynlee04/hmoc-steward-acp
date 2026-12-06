import { afterEach, describe, expect, test } from "bun:test"
import { CanonicalPermissionError, cancelledPermission, selectedPermission } from "../../src/protocol/permission"
import { translateV1PermissionRequest, validatePermissionOutcome } from "../../src/protocol/v1-permission"
import { openSdkV2Peer } from "../support/canonical-peer"

const peers: Array<Awaited<ReturnType<typeof openSdkV2Peer>>> = []

afterEach(async () => {
  for (const peer of peers.splice(0)) await peer.close()
})

describe("canonical permission contract", () => {
  test("v1 asks preserve tool identity and reject duplicate option ids", () => {
    const translated = translateV1PermissionRequest({
      sessionId: "s1",
      toolCall: { toolCallId: "call1", title: "Edit", rawInput: { path: "a.txt" } },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    }, 7)
    expect(translated.kind).toBe("translated")
    if (translated.kind !== "translated") return
    expect(translated.request).toEqual({
      requestId: 7,
      sessionId: "s1",
      title: "Edit",
      subject: { type: "tool_call", toolCallId: "call1", toolCall: { toolCallId: "call1", title: "Edit", rawInput: { path: "a.txt" } } },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    })
    expect(translateV1PermissionRequest({
      sessionId: "s1",
      toolCall: { toolCallId: "call1" },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "allow", name: "Allow again", kind: "allow_always" },
      ],
    })).toEqual({ kind: "refused", detail: "optionId values must be unique" })
  })

  test("a selected outcome must name an option offered by this request", () => {
    const translated = translateV1PermissionRequest({
      sessionId: "s1",
      toolCall: { toolCallId: "call1" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    })
    if (translated.kind !== "translated") throw new Error("fixture did not translate")
    expect(validatePermissionOutcome(translated.request, selectedPermission("allow"))).toEqual({ outcome: "selected", optionId: "allow" })
    expect(() => validatePermissionOutcome(translated.request, selectedPermission("missing"))).toThrow(CanonicalPermissionError)
    expect(validatePermissionOutcome(translated.request, cancelledPermission())).toEqual({ outcome: "cancelled" })
  })

  test("the SDK v2 Preview peer relays a canonical ask and receives the selected outcome", async () => {
    let observed: unknown
    const peer = await openSdkV2Peer({
      onPermission: async (request) => {
        observed = request
        return selectedPermission("allow")
      },
    })
    peers.push(peer)
    const session = await peer.newSession(process.cwd())
    await peer.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "canonical-permission" }] })
    expect(observed).toMatchObject({
      sessionId: session.sessionId,
      title: "Allow fixture action?",
      subject: { type: "tool_call", toolCallId: "permission-call" },
    })
    expect(await peer.settleTurn(session.sessionId)).toEqual({ state: "idle", stopReason: "end_turn" })
    await peer.close()
    peers.pop()
  }, 15_000)

  test("a cancelled canonical ask remains a cancelled wire outcome", async () => {
    const peer = await openSdkV2Peer({ onPermission: async () => cancelledPermission() })
    peers.push(peer)
    const session = await peer.newSession(process.cwd())
    await peer.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "canonical-permission" }] })
    expect(await peer.settleTurn(session.sessionId)).toEqual({ state: "idle", stopReason: "end_turn" })
    await peer.close()
    peers.pop()
  }, 15_000)
})
