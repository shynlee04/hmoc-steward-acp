import { afterEach, describe, expect, test } from "bun:test"
import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2"
import { translateV1SessionUpdate, v1ConfigOptionsToCanonical } from "../../src/protocol/v1-translator"
import {
  fromSdkMcpServer,
  fromSdkNewSessionRequest,
  fromSdkResumeSessionRequest,
  fromSdkSystemPrompt,
  toCanonicalError,
  toSdkMcpServer,
  toSdkNewSessionRequest,
  toSdkResumeSessionRequest,
  toSdkSystemPrompt,
} from "../../src/protocol/v2-request-bridge"
import { openV2Transport, V2TransportError } from "../../src/protocol/v2-transport"
import type { V2Transport } from "../../src/protocol/v2-transport"

const CLIENT = { name: "sdk-212-alignment-test", version: "0.1.0" } as const
const closers: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const close of closers.splice(0)) await close()
})

const openInMemoryV2 = async (setup: (agent: ReturnType<typeof acpV2.agent>) => void): Promise<V2Transport> => {
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>()
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>()
  const agent = acpV2.agent()
    .onRequest("initialize", () => ({
      protocolVersion: acpV2.PROTOCOL_VERSION,
      info: { name: "in-memory-sdk-v2", version: "2.12.0" },
      capabilities: { session: { systemPrompt: {} } },
      authMethods: [],
    }))
  setup(agent)
  const connection = agent.connect(acpV2.ndJsonStream(agentToClient.writable, clientToAgent.readable))
  const opened = await openV2Transport({
    input: agentToClient.readable,
    output: clientToAgent.writable,
    client: CLIENT,
  })
  if (opened.kind !== "ready") {
    throw new Error(`expected ready v2 transport, got ${opened.kind}${opened.kind === "refused" ? ` (${opened.reason})` : ""}`)
  }
  closers.push(async () => {
    await opened.transport.close()
    connection.close()
  })
  return opened.transport
}

describe("SDK 2.12.0 alignment — DiffPathPairChange.path", () => {
  test("v1-diff accepts path and legacy newPath while emitting canonical { operation, oldPath, path }", () => {
    const moveWithPath = translateV1SessionUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "t-move-1",
      content: [{ type: "diff", changes: [{ operation: "move", oldPath: "/a.ts", path: "/b.ts" }] }],
    })
    expect(moveWithPath).toEqual({
      kind: "translated",
      issues: [],
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "t-move-1",
        content: [{ type: "diff", changes: [{ operation: "move", oldPath: "/a.ts", path: "/b.ts" }] }],
      },
    })

    const copyWithLegacyNewPath = translateV1SessionUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "t-copy-1",
      content: [{ type: "diff", changes: [{ operation: "copy", oldPath: "/a.ts", newPath: "/c.ts" }] }],
    })
    expect(copyWithLegacyNewPath).toEqual({
      kind: "translated",
      issues: [],
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "t-copy-1",
        content: [{ type: "diff", changes: [{ operation: "copy", oldPath: "/a.ts", path: "/c.ts" }] }],
      },
    })
  })

  test("v2-transport decodes SDK 2.12.0 move and copy diff changes with .path over the real wire", async () => {
    const transport = await openInMemoryV2((agent) => {
      agent
        .onRequest("session/new", () => ({ sessionId: "s-diff" }))
        .onRequest("session/prompt", (ctx) => {
          void ctx.client.notify("session/update", {
            sessionId: ctx.params.sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "call-diff",
              content: [{
                type: "diff",
                changes: [
                  { operation: "move", oldPath: "/repo/old.ts", path: "/repo/new.ts" },
                  { operation: "copy", oldPath: "/repo/src.ts", path: "/repo/dup.ts" },
                ],
              }],
            },
          })
          void ctx.client.notify("session/update", {
            sessionId: ctx.params.sessionId,
            update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
          })
          return { messageId: "m-diff" }
        })
    })
    const session = await transport.newSession({ cwd: "/repo" })
    await transport.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "diff" }] })
    const update = await transport.nextUpdate(session.sessionId)
    expect(update).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-diff",
      content: [{
        type: "diff",
        changes: [
          { operation: "move", oldPath: "/repo/old.ts", path: "/repo/new.ts" },
          { operation: "copy", oldPath: "/repo/src.ts", path: "/repo/dup.ts" },
        ],
      }],
    })
    expect(await transport.settleTurn(session.sessionId)).toEqual({ state: "idle", stopReason: "end_turn" })
  })
})

describe("SDK 2.12.0 alignment — CanonicalError & multi-prompt FIFO settlement", () => {
  test("propagates CanonicalError on both IdleStateUpdate and CanonicalTurnSettlement when stopReason is error", async () => {
    const wireError = { code: -32603, message: "upstream failure", data: { retryable: false, detail: "boom" } }
    const transport = await openInMemoryV2((agent) => {
      agent
        .onRequest("session/new", () => ({ sessionId: "s-err" }))
        .onRequest("session/prompt", (ctx) => {
          void ctx.client.notify("session/update", {
            sessionId: ctx.params.sessionId,
            update: { sessionUpdate: "state_update", state: "idle", stopReason: "error", error: wireError },
          })
          return { messageId: "m-err" }
        })
    })
    const session = await transport.newSession({ cwd: "/repo" })
    await transport.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "fail" }] })
    expect(await transport.nextUpdate(session.sessionId)).toEqual({
      sessionUpdate: "state_update",
      state: "idle",
      stopReason: "error",
      error: wireError,
    })
    expect(await transport.settleTurn(session.sessionId)).toEqual({
      state: "idle",
      stopReason: "error",
      error: wireError,
    })
  })

  test("overlapping prompts settle in FIFO order and a rejected second prompt does not clobber the first", async () => {
    let promptSeq = 0
    let activeClient: acpV2.AgentContext | undefined
    const transport = await openInMemoryV2((agent) => {
      agent
        .onRequest("session/new", () => ({ sessionId: "s-fifo" }))
        .onRequest("session/prompt", (ctx) => {
          activeClient = ctx.client
          const seq = ++promptSeq
          const firstBlock = ctx.params.prompt[0]
          const text = firstBlock !== undefined && firstBlock.type === "text" && "text" in firstBlock ? firstBlock.text : ""
          if (text === "reject-me") throw acpV2.RequestError.invalidParams(undefined, "bad prompt")
          return { messageId: `m-${seq}` }
        })
    })
    const session = await transport.newSession({ cwd: "/repo" })
    const p1 = await transport.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "first" }] })
    const p2 = await transport.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "second" }] })
    expect(p1.messageId).toBe("m-1")
    expect(p2.messageId).toBe("m-2")

    // A rejected prompt while p1 & p2 are pending must not pop their queue slots.
    const rejected = await transport
      .prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "reject-me" }] })
      .then(() => "ok", (err: unknown) => (err instanceof V2TransportError ? err.failure.kind : "other"))
    expect(rejected).toBe("invalid-params")

    await activeClient!.notify("session/update", {
      sessionId: session.sessionId,
      update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
    })
    await activeClient!.notify("session/update", {
      sessionId: session.sessionId,
      update: { sessionUpdate: "state_update", state: "idle", stopReason: "max_tokens" },
    })

    expect(await transport.settleTurn(session.sessionId)).toEqual({ state: "idle", stopReason: "end_turn" })
    expect(await transport.settleTurn(session.sessionId)).toEqual({ state: "idle", stopReason: "max_tokens" })
  })
})

describe("SDK 2.12.0 alignment — NewSessionRequest, ResumeSessionRequest & v2-request-bridge", () => {
  test("converts SystemPrompt, McpServer, and _meta symmetrically and rejects v1-only sse outbound", () => {
    const sdkPrompt = toSdkSystemPrompt("Follow strict safety rules.")
    expect(sdkPrompt).toEqual({
      mode: "append",
      content: [{ type: "text", text: "Follow strict safety rules." }],
    })
    expect(fromSdkSystemPrompt(sdkPrompt)).toBe("Follow strict safety rules.")
    expect(() => fromSdkSystemPrompt({ mode: "override", content: [{ type: "text", text: "x" }] })).toThrow(V2TransportError)

    const stdioSdk = toSdkMcpServer({
      name: "local-fs",
      command: "/usr/local/bin/mcp-fs",
      args: ["--readonly"],
      env: { ROOT: "/repo" },
    })
    expect(stdioSdk).toEqual({
      type: "stdio",
      name: "local-fs",
      command: "/usr/local/bin/mcp-fs",
      args: ["--readonly"],
      env: [{ name: "ROOT", value: "/repo" }],
    })
    expect(fromSdkMcpServer(stdioSdk)).toEqual({
      type: "stdio",
      name: "local-fs",
      command: "/usr/local/bin/mcp-fs",
      args: ["--readonly"],
      env: [{ name: "ROOT", value: "/repo" }],
    })

    const httpSdk = toSdkMcpServer({
      type: "http",
      name: "bridge",
      url: "http://127.0.0.1:4321/mcp",
      headers: { Authorization: "Bearer tok" },
    })
    expect(httpSdk).toEqual({
      type: "http",
      name: "bridge",
      url: "http://127.0.0.1:4321/mcp",
      headers: [{ name: "Authorization", value: "Bearer tok" }],
    })
    expect(fromSdkMcpServer(httpSdk)).toEqual({
      type: "http",
      name: "bridge",
      url: "http://127.0.0.1:4321/mcp",
      headers: [{ name: "Authorization", value: "Bearer tok" }],
    })

    expect(() => toSdkMcpServer({ type: "sse", name: "legacy-sse", url: "http://127.0.0.1:4321/sse" })).toThrow(V2TransportError)

    const newReq = toSdkNewSessionRequest({
      cwd: "/repo",
      additionalDirectories: ["/extra"],
      mcpServers: [{ type: "stdio", name: "m1", command: "/bin/mcp" }],
      systemPrompt: "sys",
      _meta: { traceId: "t-1" },
    })
    expect(fromSdkNewSessionRequest(newReq)).toEqual({
      cwd: "/repo",
      additionalDirectories: ["/extra"],
      mcpServers: [{ type: "stdio", name: "m1", command: "/bin/mcp" }],
      systemPrompt: "sys",
      _meta: { traceId: "t-1" },
    })

    const resumeReq = toSdkResumeSessionRequest({
      sessionId: "s-1",
      cwd: "/repo",
      replayFrom: { type: "start" },
      mcpServers: [{ type: "http", name: "h1", url: "https://mcp.example.com" }],
      systemPrompt: "sys-resume",
      _meta: { resumeTag: 2 },
    })
    expect(fromSdkResumeSessionRequest(resumeReq)).toEqual({
      sessionId: "s-1",
      cwd: "/repo",
      replayFrom: { type: "start" },
      mcpServers: [{ type: "http", name: "h1", url: "https://mcp.example.com" }],
      systemPrompt: "sys-resume",
      _meta: { resumeTag: 2 },
    })
  })

  test("v2-transport newSession and resumeSession transmit mcpServers, systemPrompt, and _meta on wire", async () => {
    let seenNew: acpV2.NewSessionRequest | undefined
    let seenResume: acpV2.ResumeSessionRequest | undefined
    const transport = await openInMemoryV2((agent) => {
      agent
        .onRequest("session/new", (ctx) => {
          seenNew = ctx.params
          return { sessionId: "s-wire", _meta: { created: true } }
        })
        .onRequest("session/resume", (ctx) => {
          seenResume = ctx.params
          return { _meta: { resumed: true } }
        })
    })

    const created = await transport.newSession({
      cwd: "/repo",
      mcpServers: [{ type: "stdio", name: "tools", command: "/usr/bin/tools", env: { A: "1" } }],
      systemPrompt: "Append instructions",
      _meta: { origin: "new-test" },
    })
    expect(created).toEqual({ sessionId: "s-wire", _meta: { created: true } })
    expect(seenNew).toMatchObject({
      cwd: "/repo",
      mcpServers: [{ type: "stdio", name: "tools", command: "/usr/bin/tools", env: [{ name: "A", value: "1" }] }],
      systemPrompt: { mode: "append", content: [{ type: "text", text: "Append instructions" }] },
      _meta: { origin: "new-test" },
    })

    const resumed = await transport.resumeSession({
      sessionId: "s-wire",
      cwd: "/repo",
      replayFrom: { type: "start" },
      mcpServers: [{ type: "http", name: "bridge", url: "http://127.0.0.1:9000/mcp" }],
      systemPrompt: "Resume instructions",
      _meta: { origin: "resume-test" },
    })
    expect(resumed).toEqual({ _meta: { resumed: true } })
    expect(seenResume).toMatchObject({
      sessionId: "s-wire",
      cwd: "/repo",
      replayFrom: { type: "start" },
      mcpServers: [{ type: "http", name: "bridge", url: "http://127.0.0.1:9000/mcp" }],
      systemPrompt: { mode: "append", content: [{ type: "text", text: "Resume instructions" }] },
      _meta: { origin: "resume-test" },
    })
  })
})

describe("SDK 2.12.0 alignment — v1-translator preserved fields & grouped configOptions", () => {
  test("preserves tool_call_update.name, usage_update.cost, and session_message participant ids", () => {
    expect(translateV1SessionUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      name: "read_file",
      status: "in_progress",
    })).toEqual({
      kind: "translated",
      issues: [],
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        name: "read_file",
        status: "in_progress",
      },
    })
    expect(translateV1SessionUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-2",
      name: null,
    })).toEqual({
      kind: "translated",
      issues: [],
      update: { sessionUpdate: "tool_call_update", toolCallId: "tc-2", name: null },
    })

    expect(translateV1SessionUpdate({
      sessionUpdate: "usage_update",
      used: 500,
      size: 4000,
      cost: { amount: 0.012, currency: "USD" },
    })).toEqual({
      kind: "translated",
      issues: [],
      update: {
        sessionUpdate: "usage_update",
        used: 500,
        size: 4000,
        cost: { amount: 0.012, currency: "USD" },
      },
    })
    expect(translateV1SessionUpdate({
      sessionUpdate: "usage_update",
      used: 500,
      size: 4000,
      cost: { amount: "bad", currency: "USD" },
    })).toEqual({
      kind: "skipped",
      issue: { kind: "malformed-update", tag: "usage_update" },
    })

    expect(translateV1SessionUpdate({
      sessionUpdate: "session_message",
      messageId: "sm-1",
      senderSessionId: "ses-parent",
      recipientSessionId: "ses-child",
      senderMessageId: "msg-out",
      recipientMessageId: "msg-in",
      content: [{ type: "text", text: "delegate task" }],
    })).toEqual({
      kind: "translated",
      issues: [],
      update: {
        sessionUpdate: "session_message",
        messageId: "sm-1",
        senderSessionId: "ses-parent",
        recipientSessionId: "ses-child",
        senderMessageId: "msg-out",
        recipientMessageId: "msg-in",
        content: [{ type: "text", text: "delegate task" }],
      },
    })
  })

  test("v1ConfigOptionsToCanonical accepts both group and groupId and rejects malformed groups", () => {
    const valid = v1ConfigOptionsToCanonical([
      {
        id: "model",
        name: "Model",
        type: "select",
        currentValue: "m2",
        options: [
          { group: "fast", name: "Fast", options: [{ value: "m1", name: "M1" }] },
          { groupId: "deep", name: "Deep", options: [{ value: "m2", name: "M2" }] },
        ],
      },
    ])
    expect(valid).toEqual({
      options: [{
        configId: "model",
        name: "Model",
        type: "select",
        currentValue: "m2",
        options: [
          { groupId: "fast", name: "Fast", options: [{ value: "m1", name: "M1" }] },
          { groupId: "deep", name: "Deep", options: [{ value: "m2", name: "M2" }] },
        ],
      }],
      issues: [],
    })

    const malformed = v1ConfigOptionsToCanonical([
      {
        id: "empty-group",
        name: "Empty",
        type: "select",
        currentValue: "x",
        options: [{ groupId: "g1", name: "G1", options: [] }],
      },
      {
        id: "mixed",
        name: "Mixed",
        type: "select",
        currentValue: "x",
        options: [{ value: "x", name: "X" }, { groupId: "g2", name: "G2", options: [{ value: "y", name: "Y" }] }],
      },
    ])
    expect(malformed.options).toEqual([])
    expect(malformed.issues).toEqual([
      { kind: "invalid-config-option", index: 0 },
      { kind: "invalid-config-option", index: 1 },
    ])
  })

  test("toCanonicalError requires integer code and V2TransportError preserves RequestError details", async () => {
    expect(() => toCanonicalError({ code: 1.5, message: "bad" })).toThrow(V2TransportError)
    expect(toCanonicalError({ code: -32602, message: "Invalid", data: { field: "cwd" } })).toEqual({
      code: -32602,
      message: "Invalid",
      data: { field: "cwd" },
    })

    const transport = await openInMemoryV2((agent) => {
      agent.onRequest("session/new", () => {
        throw new acpV2.RequestError(-32602, "Invalid workspace path", { field: "cwd" })
      })
    })
    const caught = await transport
      .newSession({ cwd: "/repo" })
      .then(() => undefined)
      .catch((error: unknown) => error)
    expect(caught).toBeInstanceOf(V2TransportError)
    if (caught instanceof V2TransportError) {
      expect(caught.failure).toEqual({ kind: "invalid-params" })
      expect(caught.message).toContain("Invalid workspace path")
      expect(Reflect.get(caught, "data")).toEqual({ field: "cwd" })
    }
  })

  test("supports CapabilityObject PromptCapabilities and stdio McpCapabilities over v2", async () => {
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>()
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>()
    const agent = acpV2.agent().onRequest("initialize", () => ({
      protocolVersion: acpV2.PROTOCOL_VERSION,
      info: { name: "in-memory-sdk-v2", version: "2.12.0" },
      capabilities: {
        session: {
          prompt: { image: {}, audio: { _meta: { mime: "audio/wav" } } },
          mcp: { stdio: {}, http: { _meta: { auth: "bearer" } } },
        },
      },
      authMethods: [],
    }))
    const connection = agent.connect(acpV2.ndJsonStream(agentToClient.writable, clientToAgent.readable))
    const opened = await openV2Transport({
      input: agentToClient.readable,
      output: clientToAgent.writable,
      client: CLIENT,
    })
    expect(opened.kind).toBe("ready")
    if (opened.kind === "ready") {
      closers.push(async () => {
        await opened.transport.close()
        connection.close()
      })
      expect(opened.transport.initialize.capabilities?.session?.prompt).toEqual({
        image: { supported: true },
        audio: { supported: true, _meta: { mime: "audio/wav" } },
        embeddedContext: null,
      })
      expect(opened.transport.initialize.capabilities?.session?.mcp).toEqual({
        stdio: { supported: true },
        http: { supported: true, _meta: { auth: "bearer" } },
      })
    }
  })
})
