import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { agent as sdkAgent, RequestError, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk/experimental/v2"
import {
  createInitializeFrameTap,
  openNegotiatedTransport,
  openV2Transport,
  v2RequestFailureOf,
  V2TransportError,
} from "../../src/protocol/v2-transport"
import type { V2Transport, V2TransportResult } from "../../src/protocol/v2-transport"
import { spawnScriptedV1Peer, spawnSdkPeer } from "../support/canonical-peer"
import type { PeerProcess } from "../support/canonical-peer"

const CLIENT = { name: "hivemind-steward-oc-devin", version: "0.1.0" } as const

const peers: PeerProcess[] = []
const dirs: string[] = []
const transports: V2Transport[] = []

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "v2-transport-"))
  dirs.push(dir)
  return dir
}

const peerFor = (mode: string): PeerProcess => {
  const peer = spawnSdkPeer(mode)
  peers.push(peer)
  return peer
}

const scriptedPeerFor = (env: Record<string, string> = {}): PeerProcess => {
  const peer = spawnScriptedV1Peer(env)
  peers.push(peer)
  return peer
}

const ready = async (peer: PeerProcess): Promise<V2Transport> => {
  const opened: V2TransportResult = await openV2Transport({
    input: peer.input,
    output: peer.output,
    client: CLIENT,
  })
  if (opened.kind !== "ready") throw new Error(`transport refused: ${opened.kind}`)
  transports.push(opened.transport)
  return opened.transport
}

afterEach(async () => {
  for (const transport of transports.splice(0)) await transport.close()
  for (const peer of peers.splice(0)) await peer.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("ACP v2 transport — initialization over the real SDK Preview peer", () => {
  test("initializes with empty client capabilities and creates a canonical session", async () => {
    const peer = peerFor("v2")
    const transport = await ready(peer)

    expect(transport.initialize.info).toEqual({ name: "sdk-v2-peer", version: "0.0.1" })
    expect(transport.initialize.capabilities?.session).not.toBeNull()
    expect(transport.initialize.authMethods).toEqual([{ type: "agent", methodId: "device", name: "Device login" }])

    const session = await transport.newSession({ cwd: tempDir() })
    expect(session.sessionId).toBe("sdk-v2-session")
    expect(session.configOptions?.map((option) => option.configId)).toEqual(["mode", "verbose"])

    const rows = peer.rows()
    expect(rows[0]?.["method"]).toBe("initialize")
    expect(rows[0]?.["params"]).toMatchObject({
      protocolVersion: 2,
      info: { name: "hivemind-steward-oc-devin", version: "0.1.0" },
    })
    const initializeParams = rows[0]?.["params"] as Record<string, unknown>
    expect(initializeParams["capabilities"]).toEqual({})
    expect(peer.methods()).toEqual(["initialize", "session/new"])
  })

  test("a strict v1 initialize reply is downgrade evidence, never a ready transport", async () => {
    const peer = peerFor("raw-v1")
    const opened = await openV2Transport({ input: peer.input, output: peer.output, client: CLIENT })
    expect(opened).toEqual({
      kind: "v1-downgrade",
      evidence: {
        kind: "v1-initialize-response",
        response: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: false, prompt: null, mcp: null },
          agentInfo: null,
          authMethods: [],
        },
      },
    })
    expect(peer.methods()).toEqual(["initialize"])
  })

  test("a v1-shaped version-2 echo refuses as a schema mismatch without a second initialize", async () => {
    const peer = peerFor("raw-malformed-v2")
    const opened = await openV2Transport({ input: peer.input, output: peer.output, client: CLIENT })
    expect(opened).toEqual({ kind: "refused", reason: "schema-mismatch" })
    expect(peer.methods()).toEqual(["initialize"])
  })

  test("a supported-version error downgrades; an auth error refuses", async () => {
    const downgradePeer = peerFor("raw-unsupported")
    expect(await openV2Transport({ input: downgradePeer.input, output: downgradePeer.output, client: CLIENT })).toEqual({
      kind: "v1-downgrade",
      evidence: { kind: "unsupported-protocol-version", supported: [1] },
    })
    expect(downgradePeer.methods()).toEqual(["initialize"])

    const authPeer = peerFor("raw-auth-error")
    expect(await openV2Transport({ input: authPeer.input, output: authPeer.output, client: CLIENT })).toEqual({
      kind: "refused",
      reason: "auth-required",
    })
    expect(authPeer.methods()).toEqual(["initialize"])
  })

  test("a byte-decode failure refuses as a transport fault", async () => {
    const peer = peerFor("raw-garbage")
    const opened = await openV2Transport({ input: peer.input, output: peer.output, client: CLIENT })
    expect(opened.kind).toBe("refused")
    if (opened.kind !== "refused") return
    expect(opened.reason.startsWith("transport-")).toBe(true)
  }, 15_000)
})

describe("ACP v2 transport — sessions, settlement, and typed failures", () => {
  test("resume sends sessionId and absolute cwd and routes updates by session", async () => {
    const peer = peerFor("v2")
    const transport = await ready(peer)
    const created = await transport.newSession({ cwd: tempDir() })

    const cwd = tempDir()
    const resumed = await transport.resumeSession({ sessionId: created.sessionId, cwd })
    expect(resumed.configOptions?.map((option) => option.configId)).toEqual(["mode", "verbose"])

    const resumeRow = peer.rows().find((row) => row["method"] === "session/resume")
    expect(resumeRow?.["params"]).toEqual({ sessionId: "sdk-v2-session", cwd })

    expect((await transport.nextUpdate(created.sessionId)).sessionUpdate).toBe("state_update")

    const receipt = await transport.prompt({
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "canonical-hello" }],
    })
    expect(receipt.messageId.startsWith("sdk-v2-message-")).toBe(true)

    const update = await transport.nextUpdate(created.sessionId)
    expect(update.sessionUpdate).toBe("agent_message_chunk")

    const settlement = await transport.settleTurn(created.sessionId)
    expect(settlement).toEqual({ state: "idle", stopReason: "end_turn" })
  })

  test("a peer disconnect rejects parked update and settlement waiters as connection-closed", async () => {
    const peer = peerFor("v2")
    const transport = await ready(peer)
    const created = await transport.newSession({ cwd: tempDir() })
    const parked = Promise.allSettled([transport.nextUpdate(created.sessionId), transport.settleTurn(created.sessionId)])
    await peer.close()
    const settled = await parked
    expect(settled.map((outcome) => outcome.status)).toEqual(["rejected", "rejected"])
    for (const outcome of settled) {
      expect(outcome.status === "rejected" ? outcome.reason : undefined).toMatchObject({ failure: { kind: "connection-closed" } })
    }
  })

  test("a resume snapshot is never an idle signal for the next turn", async () => {
    const peer = peerFor("v2")
    const transport = await ready(peer)
    const created = await transport.newSession({ cwd: tempDir() })
    await transport.resumeSession({ sessionId: created.sessionId, cwd: tempDir() })

    const raced = await Promise.race([
      transport.settleTurn(created.sessionId).then(
        () => "settled" as const,
        () => "refused" as const,
      ),
      new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 150)),
    ])
    expect(raced).toBe("waiting")

    const fresh = await transport.newSession({ cwd: tempDir() })
    await transport.prompt({ sessionId: fresh.sessionId, prompt: [{ type: "text", text: "after-resume" }] })
    expect(await transport.settleTurn(fresh.sessionId)).toEqual({ state: "idle", stopReason: "end_turn" })
  })

  test("config writes replace the held options and boolean options are shared capability", async () => {
    const peer = peerFor("v2")
    const transport = await ready(peer)
    const created = await transport.newSession({ cwd: tempDir() })

    const selectOptions = await transport.setConfigOption({
      sessionId: created.sessionId,
      configId: "mode",
      type: "id",
      value: "fast",
    })
    const mode = selectOptions.find((option) => option.configId === "mode")
    expect(mode?.type === "select" ? mode.currentValue : undefined).toBe("fast")

    const booleanOptions = await transport.setConfigOption({
      sessionId: created.sessionId,
      configId: "verbose",
      type: "boolean",
      value: true,
    })
    const verbose = booleanOptions.find((option) => option.configId === "verbose")
    expect(verbose?.type === "boolean" ? verbose.currentValue : undefined).toBe(true)
    expect(transport.configOptions(created.sessionId)?.length).toBe(2)
  })

  test("cancellation settles the in-flight turn as cancelled", async () => {
    const peer = peerFor("v2")
    const transport = await ready(peer)
    const created = await transport.newSession({ cwd: tempDir() })

    await transport.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "canonical-slow" }] })
    await transport.cancelSession(created.sessionId)
    expect(await transport.settleTurn(created.sessionId)).toEqual({ state: "idle", stopReason: "cancelled" })
  })

  test("unknown sessions fail with a typed session-not-found failure", async () => {
    const peer = peerFor("v2")
    const transport = await ready(peer)

    const failure = await transport
      .resumeSession({ sessionId: "unknown-session", cwd: tempDir() })
      .then(() => undefined)
      .catch((error: unknown) => (error instanceof V2TransportError ? error.failure : undefined))
    expect(failure).toEqual({ kind: "session-not-found" })
  })

  test("unknown and custom updates are preserved as typed evidence, never fatal", async () => {
    const peer = peerFor("v2")
    const transport = await ready(peer)
    const created = await transport.newSession({ cwd: tempDir() })

    await transport.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "unknown-update" }] })
    const first = await transport.nextUpdate(created.sessionId)
    expect(first.sessionUpdate).toBe("agent_message_chunk")
    expect(await transport.nextUpdate(created.sessionId)).toMatchObject({ sessionUpdate: "tool_call_update" })
    expect(await transport.nextUpdate(created.sessionId)).toMatchObject({ sessionUpdate: "usage_update" })
    const vendor = await transport.nextUpdate(created.sessionId)
    expect(vendor.sessionUpdate).toBe("_vendor_update")
    expect("detail" in vendor ? vendor.detail : undefined).toBe("vendor")
    const future = await transport.nextUpdate(created.sessionId)
    expect(future.sessionUpdate).toBe("future_update")
    expect("detail" in future ? future.detail : undefined).toBe("kept")
    expect(await transport.settleTurn(created.sessionId)).toEqual({ state: "idle", stopReason: "end_turn" })
  })

  test("the stable vocabulary projects all 24 named tags plus unknown branches", async () => {
    const peer = peerFor("v2")
    const transport = await ready(peer)
    const created = await transport.newSession({ cwd: tempDir() })

    await transport.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "canonical-vocabulary" }] })
    const tags: string[] = []
    for (let index = 0; index < 26; index++) {
      const update = await transport.nextUpdate(created.sessionId)
      tags.push(update.sessionUpdate)
    }
    expect(tags).toEqual([
      "user_message_chunk",
      "user_message",
      "agent_message_chunk",
      "agent_message",
      "agent_thought_chunk",
      "agent_thought",
      "state_update",
      "tool_call_content_chunk",
      "tool_call_update",
      "terminal_update",
      "terminal_output_chunk",
      "plan_update",
      "plan_removed",
      "available_commands_update",
      "config_option_update",
      "session_info_update",
      "usage_update",
      "notice",
      "compaction_update",
      "compaction_summary_chunk",
      "replay_complete",
      "subagent_update",
      "session_message",
      "session_message_chunk",
      "_vendor_update",
      "future_update",
    ])
    expect(await transport.settleTurn(created.sessionId)).toEqual({ state: "idle", stopReason: "end_turn" })
  }, 15_000)
})

describe("ACP v2 transport — supported downgrade orchestration", () => {
  test("a supported downgrade opens one fresh v1 connection with one full v1 initialize each", async () => {
    const first = peerFor("raw-v1")
    const fresh = scriptedPeerFor({ FAKE_ACP_SCENARIO: "basic" })
    let opens = 0

    const opened = await openNegotiatedTransport({
      input: first.input,
      output: first.output,
      client: CLIENT,
      v1Capabilities: { fs: { readTextFile: true }, terminal: true },
      openV1Connection: () => {
        opens += 1
        return { input: fresh.input, output: fresh.output }
      },
    })

    expect(opens).toBe(1)
    expect(opened.kind).toBe("v1")
    if (opened.kind !== "v1") return
    expect(opened.initialize).toMatchObject({
      protocolVersion: 1,
      agentInfo: { name: "fake-devin" },
      authMethods: [],
    })
    expect(first.methods()).toEqual(["initialize"])
    expect(fresh.methods()).toEqual(["initialize"])
    expect(fresh.rows()[0]?.["params"]).toEqual({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true }, terminal: true },
      clientInfo: { name: "hivemind-steward-oc-devin", version: "0.1.0" },
    })
  }, 15_000)

  test("a malformed error envelope refuses without opening a fresh connection", async () => {
    const first = peerFor("raw-malformed-error")
    let opens = 0
    const opened = await openNegotiatedTransport({
      input: first.input,
      output: first.output,
      client: CLIENT,
      openV1Connection: () => {
        opens += 1
        return { input: first.input, output: first.output }
      },
    })

    expect(opened).toEqual({ kind: "refused", reason: "malformed-frame" })
    expect(opens).toBe(0)
    expect(first.methods()).toEqual(["initialize"])
  })

  test("a v2 acceptance and an auth refusal both keep the v1 factory unopened", async () => {
    const accepted = peerFor("v2")
    let opens = 0
    const ready = await openNegotiatedTransport({
      input: accepted.input,
      output: accepted.output,
      client: CLIENT,
      openV1Connection: () => {
        opens += 1
        return { input: accepted.input, output: accepted.output }
      },
    })
    expect(ready.kind).toBe("v2")
    if (ready.kind === "v2") transports.push(ready.transport)

    const auth = peerFor("raw-auth-error")
    expect(
      await openNegotiatedTransport({
        input: auth.input,
        output: auth.output,
        client: CLIENT,
        openV1Connection: () => {
          opens += 1
          return { input: auth.input, output: auth.output }
        },
      }),
    ).toEqual({ kind: "refused", reason: "auth-required" })
    expect(opens).toBe(0)
  }, 15_000)
})

describe("ACP v2 transport — truthful failure typing and frame retention", () => {
  test("a malformed session response is a typed schema mismatch, not a closed connection", async () => {
    const peer = peerFor("raw-malformed-session")
    const transport = await ready(peer)
    const failure = await transport
      .newSession({ cwd: tempDir() })
      .then(() => undefined)
      .catch((error: unknown) => (error instanceof V2TransportError ? error.failure : undefined))
    expect(failure).toEqual({ kind: "schema-mismatch" })
  })

  test("failure classification distinguishes schema, protocol and closure failures", () => {
    expect(v2RequestFailureOf(new Error("boom"), false)).toEqual({ kind: "protocol-error" })
    expect(
      v2RequestFailureOf({ name: "ZodError", issues: [], format: () => "" }, false),
    ).toEqual({ kind: "schema-mismatch" })
    expect(v2RequestFailureOf(new Error("ACP connection closed"), true)).toEqual({ kind: "connection-closed" })
    expect(v2RequestFailureOf(new RequestError(-32002, "missing"), false)).toEqual({ kind: "session-not-found" })
    expect(v2RequestFailureOf(new RequestError(-32999, "other"), false)).toEqual({ kind: "json-rpc", code: -32999 })
  })

  test("the initialize frame tap releases inbound and outbound frames", async () => {
    const outbound = new TransformStream<Uint8Array, Uint8Array>()
    const inbound = new TransformStream<Uint8Array, Uint8Array>()
    void outbound.readable.pipeTo(inbound.writable)
    const tap = createInitializeFrameTap(ndJsonStream(outbound.writable, inbound.readable))
    const writer = tap.writable.getWriter()
    const reader = tap.readable.getReader()

    const first = { jsonrpc: "2.0", id: 7, result: {} } as const
    await writer.write(first)
    expect(await reader.read()).toEqual({ done: false, value: first })
    expect(tap.release()).toEqual({ inbound: [first], outbound: [first] })

    const second = { jsonrpc: "2.0", id: 8, result: {} } as const
    await writer.write(second)
    expect(await reader.read()).toEqual({ done: false, value: second })
    expect(tap.release()).toEqual({ inbound: [], outbound: [] })

    await writer.close()
  })

  test("ignores spurious idle without stopReason and preserves FIFO across early updates and rejected prompts", async () => {
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>()
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>()
    let promptCount = 0
    const peer = sdkAgent()
      .onRequest("initialize", () => ({
        protocolVersion: PROTOCOL_VERSION,
        info: { name: "spurious-idle-peer", version: "2.12.0" },
        capabilities: { session: {} },
        authMethods: [],
      }))
      .onRequest("session/new", () => ({ sessionId: "ses-fifo" }))
      .onRequest("session/resume", (ctx) => {
        void ctx.client.notify("session/update", {
          sessionId: "ses-fifo",
          update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
        })
        return { configOptions: [] }
      })
      .onRequest("session/prompt", (ctx) => {
        promptCount += 1
        if (promptCount === 2) {
          throw new RequestError(-32602, "rejected prompt")
        }
        void ctx.client.notify("session/update", {
          sessionId: "ses-fifo",
          update: { sessionUpdate: "state_update", state: "idle" },
        })
        void ctx.client.notify("session/update", {
          sessionId: "ses-fifo",
          update:
            promptCount === 1
              ? { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" }
              : { sessionUpdate: "state_update", state: "idle", stopReason: "max_tokens" },
        })
        return { messageId: `m-${promptCount}` }
      })
    const peerConn = peer.connect(ndJsonStream(agentToClient.writable, clientToAgent.readable))
    const opened = await openV2Transport({ input: agentToClient.readable, output: clientToAgent.writable, client: CLIENT })
    expect(opened.kind).toBe("ready")
    if (opened.kind !== "ready") return
    transports.push(opened.transport)

    await opened.transport.newSession({ cwd: tempDir() })
    await opened.transport.resumeSession({ sessionId: "ses-fifo", cwd: tempDir() })
    // Spurious idle emitted during resumeSession must NOT settle the first prompt prematurely.
    await opened.transport.prompt({
      sessionId: "ses-fifo",
      prompt: [{ type: "text", text: "turn 1" }],
    })
    const first = await opened.transport.settleTurn("ses-fifo")
    expect(first.stopReason).toBe("end_turn")
    const rejected = await opened.transport
      .prompt({
        sessionId: "ses-fifo",
        prompt: [{ type: "text", text: "turn 2 rejected" }],
      })
      .then(() => "ok", (err: unknown) => (err instanceof V2TransportError ? err.failure.kind : "other"))
    expect(rejected).toBe("invalid-params")
    await opened.transport.prompt({
      sessionId: "ses-fifo",
      prompt: [{ type: "text", text: "turn 3 accepted" }],
    })
    const third = await opened.transport.settleTurn("ses-fifo")
    expect(third.stopReason).toBe("max_tokens")
    peerConn.close()
  })

  test("forwards earlyResult when prompt 1 rejects while prompt 2 is still sending", async () => {
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>()
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>()
    let promptCount = 0
    let markSecondArrived!: () => void
    const secondArrived = new Promise<void>((resolve) => {
      markSecondArrived = resolve
    })
    let releaseSecond!: () => void
    const allowSecondResolve = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })

    const peer = sdkAgent()
      .onRequest("initialize", () => ({
        protocolVersion: PROTOCOL_VERSION,
        info: { name: "early-result-sending-peer", version: "2.12.0" },
        capabilities: { session: {} },
        authMethods: [],
      }))
      .onRequest("session/new", () => ({ sessionId: "ses-early-sending" }))
      .onRequest("session/prompt", async (ctx) => {
        promptCount += 1
        if (promptCount === 1) {
          await secondArrived
          await ctx.client.notify("session/update", {
            sessionId: "ses-early-sending",
            update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
          })
          throw new RequestError(-32602, "prompt 1 rejected after early idle")
        }
        markSecondArrived()
        await allowSecondResolve
        return { messageId: "m-2" }
      })
    const peerConn = peer.connect(ndJsonStream(agentToClient.writable, clientToAgent.readable))
    const opened = await openV2Transport({ input: agentToClient.readable, output: clientToAgent.writable, client: CLIENT })
    expect(opened.kind).toBe("ready")
    if (opened.kind !== "ready") return
    transports.push(opened.transport)

    await opened.transport.newSession({ cwd: tempDir() })
    const p1 = opened.transport
      .prompt({ sessionId: "ses-early-sending", prompt: [{ type: "text", text: "first" }] })
      .then(() => "ok", (err: unknown) => (err instanceof V2TransportError ? err.failure.kind : "other"))
    const p2 = opened.transport.prompt({
      sessionId: "ses-early-sending",
      prompt: [{ type: "text", text: "second" }],
    })

    expect(await p1).toBe("invalid-params")
    releaseSecond()
    expect(await p2).toEqual({ messageId: "m-2" })
    expect(await opened.transport.settleTurn("ses-early-sending")).toEqual({
      state: "idle",
      stopReason: "end_turn",
    })
    peerConn.close()
  })
})
