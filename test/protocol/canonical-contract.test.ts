import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openScriptedV1Peer, openSdkV2Peer } from "../support/canonical-peer"
import type { CanonicalPeer } from "../support/canonical-peer"

const FACTORIES = [
  { label: "real SDK v2 Preview peer", wire: 2, open: openSdkV2Peer },
  { label: "scripted v1 fake", wire: 1, open: openScriptedV1Peer },
] as const

const peers: CanonicalPeer[] = []
const dirs: string[] = []

afterEach(async () => {
  for (const peer of peers.splice(0)) await peer.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "canonical-contract-"))
  dirs.push(dir)
  return dir
}

type ChunkUpdate = Extract<
  Awaited<ReturnType<CanonicalPeer["nextUpdate"]>>,
  { readonly sessionUpdate: "agent_message_chunk" }
>

const isChunk = (update: Awaited<ReturnType<CanonicalPeer["nextUpdate"]>>): update is ChunkUpdate =>
  update.sessionUpdate === "agent_message_chunk" && "content" in update

const textOf = (update: Awaited<ReturnType<CanonicalPeer["nextUpdate"]>>): string | undefined => {
  if (!isChunk(update)) return undefined
  const content = update.content
  return content.type === "text" && "text" in content && typeof content.text === "string"
    ? content.text
    : undefined
}

const waitForText = async (peer: CanonicalPeer, sessionId: string, expected: string): Promise<boolean> => {
  for (let index = 0; index < 40; index++) {
    const update = await peer.nextUpdate(sessionId)
    const text = textOf(update)
    if (text !== undefined && text.includes(expected)) return true
  }
  return false
}

for (const factory of FACTORIES) {
  describe(`canonical contract — ${factory.label}`, () => {
    const connect = async (): Promise<CanonicalPeer> => {
      const peer = await factory.open()
      peers.push(peer)
      return peer
    }

    test("canonical initialization reports implementation identity and auth methods", async () => {
      const peer = await connect()
      expect(peer.wire).toBe(factory.wire)
      expect(peer.info.name.length).toBeGreaterThan(0)
      expect(peer.info.version.length).toBeGreaterThan(0)
      expect(Array.isArray(peer.authMethods)).toBe(true)
      for (const method of peer.authMethods) {
        expect(method.methodId.length).toBeGreaterThan(0)
        expect(method.name.length).toBeGreaterThan(0)
      }
    })

    test("session identity and the advertised config vocabulary are canonical", async () => {
      const peer = await connect()
      const session = await peer.newSession(tempDir())
      expect(session.sessionId.length).toBeGreaterThan(0)
      const options = session.configOptions ?? []
      expect(options.length).toBeGreaterThan(0)
      expect(options.some((option) => option.type === "select")).toBe(true)
      expect(options.some((option) => option.type === "boolean")).toBe(true)
      for (const option of options) {
        expect(option.configId.length).toBeGreaterThan(0)
        if (option.type === "select" && "currentValue" in option && typeof option.currentValue === "string") {
          expect(option.currentValue.length).toBeGreaterThan(0)
        }
      }
      expect(session.sessionId.length).toBeGreaterThan(0)
    })

    test("prompt inserts or dispatches, streams canonical events, and settles idle", async () => {
      const peer = await connect()
      const session = await peer.newSession(tempDir())
      const receipt = await peer.prompt({
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "canonical-hello" }],
      })
      expect(receipt.kind).toBe(factory.wire === 2 ? "inserted" : "dispatched")
      if (receipt.kind === "inserted") expect(receipt.messageId.length).toBeGreaterThan(0)

      expect(await waitForText(peer, session.sessionId, "canonical-hello")).toBe(true)
      expect(await peer.settleTurn(session.sessionId)).toEqual({ state: "idle", stopReason: "end_turn" })
    }, 15_000)

    test("resume keeps the session identity, routes updates, and never treats the snapshot as idle", async () => {
      const peer = await connect()
      const session = await peer.newSession(tempDir())
      const resumed = await peer.resumeSession({ sessionId: session.sessionId, cwd: tempDir() })
      expect(resumed.configOptions?.length ?? 0).toBeGreaterThan(0)

      const settlement = peer.settleTurn(session.sessionId)
      const raced = await Promise.race([
        settlement.then(() => "settled" as const, () => "refused" as const),
        new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 150)),
      ])
      expect(raced).toBe("waiting")

      const receipt = await peer.prompt({
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "canonical-resume" }],
      })
      expect(receipt.kind === "inserted" ? receipt.messageId.length > 0 : true).toBe(true)
      expect(await waitForText(peer, session.sessionId, "canonical-resume")).toBe(true)
      expect(await settlement).toEqual({ state: "idle", stopReason: "end_turn" })
    }, 15_000)

    test("cancellation settles the in-flight turn through the peer router", async () => {
      const peer = await connect()
      const session = await peer.newSession(tempDir())
      await peer.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "canonical-slow" }] })
      await new Promise((resolve) => setTimeout(resolve, 60))
      await peer.cancelSession(session.sessionId)
      expect(await peer.settleTurn(session.sessionId)).toEqual({ state: "idle", stopReason: "cancelled" })
    }, 15_000)

    test("an unknown continuation is a typed session-not-found failure", async () => {
      const peer = await connect()
      expect(await peer.refusalOfResume("missing-session")).toEqual({ kind: "session-not-found" })
    })

    test("select and boolean config writes both replace the canonical option list", async () => {
      const peer = await connect()
      const session = await peer.newSession(tempDir())

      const selectOptions = await peer.setConfigOption(session.sessionId, "mode", "plan")
      const mode = selectOptions.find((option) => option.configId === "mode")
      expect(mode?.type === "select" ? mode.currentValue : undefined).toBe("plan")
      expect(peer.methods()).toContain(factory.wire === 1 ? "session/set_mode" : "session/set_config_option")

      const booleanOptions = await peer.setConfigOption(session.sessionId, "verbose", true)
      const verbose = booleanOptions.find((option) => option.configId === "verbose")
      expect(verbose?.type === "boolean" ? verbose.currentValue : undefined).toBe(true)
      expect(peer.methods()).toContain("session/set_config_option")
    })
  })
}

describe("canonical contract — v1 translation issue path", () => {
  test("unsupported updates and malformed config options are reported, never silently dropped", async () => {
    const peer = await openScriptedV1Peer({
      config: [
        { id: "broken", name: "Broken", type: "select", currentValue: "", options: [] },
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "plan",
          options: [{ value: "plan", name: "Plan" }],
        },
        { id: "verbose", name: "Verbose", type: "boolean", currentValue: false },
      ],
    })
    peers.push(peer)

    const session = await peer.newSession(tempDir())
    expect(peer.translationIssues()).toContainEqual({ kind: "invalid-config-option", index: 0 })
    expect(session.configOptions?.map((option) => option.configId)).toEqual(["mode", "verbose"])

    await peer.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "canonical-issues" }] })
    expect(await peer.settleTurn(session.sessionId)).toEqual({ state: "idle", stopReason: "end_turn" })
    expect(peer.translationIssues().length).toBeGreaterThan(0)
    expect(peer.droppedTranslationIssues()).toBe(0)
  }, 15_000)
})
