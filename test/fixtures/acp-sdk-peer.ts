import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"
import { Writable } from "node:stream"
import * as acpV1 from "@agentclientprotocol/sdk"
import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2"

const mode = process.argv[2] ?? "v2"
const logPath = process.env["ACP_SDK_PEER_LOG"]
const record = (entry: Record<string, unknown>): void => {
  if (logPath !== undefined) appendFileSync(logPath, JSON.stringify(entry) + "\n")
}

const captureSdkInput = (): ReadableStream<Uint8Array> => {
  let pending = Buffer.alloc(0)
  return new ReadableStream<Uint8Array>({
    start(controller) {
      process.stdin.on("data", (chunk: Buffer) => {
        let bytes = Buffer.concat([pending, chunk])
        let newline = bytes.indexOf(0x0a)
        while (newline >= 0) {
          const line = bytes.subarray(0, newline)
          if (line.toString("utf8").trim().length > 0) {
            const decoded: unknown = JSON.parse(line.toString("utf8"))
            if (decoded !== null && typeof decoded === "object" && !Array.isArray(decoded)) {
              const message = decoded as Record<string, unknown>
              record({ method: message["method"], params: message["params"] })
            }
          }
          bytes = bytes.subarray(newline + 1)
          newline = bytes.indexOf(0x0a)
        }
        pending = bytes
        controller.enqueue(new Uint8Array(chunk))
      })
      process.stdin.on("end", () => controller.close())
      process.stdin.on("error", (error: unknown) => controller.error(error))
    },
  })
}

if (mode === "raw-garbage") {
  process.stdout.write("this line is not a JSON-RPC frame\n")
  process.stdin.resume()
  process.stdin.on("end", () => process.exit(0))
} else if (mode.startsWith("raw-")) {
  const lines = createInterface({ input: process.stdin })
  for await (const line of lines) {
    if (line.trim() === "") continue
    const decoded: unknown = JSON.parse(line)
    if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) continue
    const message = decoded as Record<string, unknown>
    const method = message["method"]
    if (typeof method !== "string") continue
    record({ method, params: message["params"] })
    if (mode === "raw-malformed-session" && method === "session/new") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message["id"], result: {} }) + "\n")
      continue
    }
    if (method !== "initialize") continue
    if (mode === "raw-unsupported") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: message["id"],
        error: { code: -32022, message: "Unsupported protocol version", data: { requested: 2, supported: [1] } },
      }) + "\n")
      continue
    }
    if (mode === "raw-malformed-error") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: message["id"],
        error: { code: -32022, data: { requested: 2, supported: [1] } },
      }) + "\n")
      continue
    }
    if (mode === "raw-auth-error") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: message["id"],
        error: { code: -32000, message: "Authentication required" },
      }) + "\n")
      continue
    }
    const result = mode === "raw-v1"
      ? { protocolVersion: 1, agentCapabilities: { loadSession: false }, authMethods: [] }
      : mode === "raw-malformed-session"
        ? { protocolVersion: 2, info: { name: "raw-v2-peer", version: "0.0.1" } }
        : { protocolVersion: 2, agentCapabilities: { loadSession: false }, authMethods: [] }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message["id"], result }) + "\n")
  }
} else {
  const output = Writable.toWeb(process.stdout)
  const input = captureSdkInput()
  if (mode === "v1") {
    const stream = acpV1.ndJsonStream(output, input)
    acpV1.agent()
      .onRequest("initialize", () => {
        return {
          protocolVersion: acpV1.PROTOCOL_VERSION,
          agentCapabilities: { loadSession: true },
          agentInfo: { name: "sdk-v1-peer", version: "0.0.1" },
          authMethods: [],
        }
      })
      .onRequest("session/new", () => ({ sessionId: "sdk-v1-session" }))
      .connect(stream)
  } else {
    const stream = acpV2.ndJsonStream(output, input)
    const clientInfo = { name: "sdk-v2-peer", version: "0.0.1" }
    const createdSessions = new Set<string>()
    let sessionSeq = 0
    const nextSessionId = (): string => {
      sessionSeq += 1
      const created = sessionSeq === 1 ? "sdk-v2-session" : `sdk-v2-session-${sessionSeq}`
      createdSessions.add(created)
      return created
    }
    const configState = { mode: "default", verbose: false }
    const configOptions = (): acpV2.SessionConfigOption[] => [
      {
        configId: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: configState.mode,
        options: [
          { value: "default", name: "Default" },
          { value: "fast", name: "Fast" },
        ],
      },
      { configId: "verbose", name: "Verbose", type: "boolean", currentValue: configState.verbose },
    ]
    const availableCommands: acpV2.AvailableCommand[] = [{ type: "command", name: "plan", description: "Plan the work" }]
    let messageSeq = 0
    let tokenSeq = 0
    const turnTokens = new Map<string, number>()
    const cancelledTokens = new Set<number>()

    const emit = (client: acpV2.AgentContext, session: string, update: acpV2.SessionUpdate): void => {
      void client.notify("session/update", { sessionId: session, update }).catch(() => {})
    }

    const emitIdle = (client: acpV2.AgentContext, session: string, stopReason: "end_turn" | "cancelled"): void => {
      const update: acpV2.SessionUpdate = stopReason === "end_turn"
        ? { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" }
        : { sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" }
      emit(client, session, update)
    }

    const emitFuture = (client: acpV2.AgentContext, session: string, tag: string, detail: string): void => {
      const update = { sessionUpdate: tag, detail }
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: session, update },
      }) + "\n")
      void client
    }

    const emitVocabulary = async (client: acpV2.AgentContext, session: string): Promise<void> => {
      const content: acpV2.ContentBlock = { type: "text", text: "vocabulary" }
      const updates: acpV2.SessionUpdate[] = [
        { sessionUpdate: "user_message_chunk", messageId: "msg-u", content },
        { sessionUpdate: "user_message", messageId: "msg-u", content: [content] },
        { sessionUpdate: "agent_message_chunk", messageId: "msg-a", content },
        { sessionUpdate: "agent_message", messageId: "msg-a", content: [content] },
        { sessionUpdate: "agent_thought_chunk", messageId: "msg-t", content },
        { sessionUpdate: "agent_thought", messageId: "msg-t", content: [content] },
        { sessionUpdate: "state_update", state: "running", background: [{ type: "terminal", terminalId: "term-bg" }] },
        {
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: "call-v",
          content: { type: "content", content },
        },
        { sessionUpdate: "tool_call_update", toolCallId: "call-v", status: "in_progress" },
        { sessionUpdate: "terminal_update", terminalId: "term-v", command: "echo", output: { data: "hi" } },
        { sessionUpdate: "terminal_output_chunk", terminalId: "term-v", data: "hi" },
        {
          sessionUpdate: "plan_update",
          plan: { type: "items", planId: "plan-v", entries: [{ content: "step", priority: "high", status: "pending" }] },
        },
        { sessionUpdate: "plan_removed", planId: "plan-v" },
        { sessionUpdate: "available_commands_update", availableCommands },
        { sessionUpdate: "config_option_update", configOptions: configOptions() },
        { sessionUpdate: "session_info_update", title: "vocabulary" },
        { sessionUpdate: "usage_update", used: 12, size: 4096 },
        { sessionUpdate: "notice", severity: "info", title: "notice" },
        { sessionUpdate: "compaction_update", compactionId: "compact-v", status: "running" },
        { sessionUpdate: "compaction_summary_chunk", compactionId: "compact-v", content },
        { sessionUpdate: "replay_complete" },
        { sessionUpdate: "subagent_update", sessionId: "child-v", title: "child" },
        { sessionUpdate: "session_message", messageId: "msg-m", content: [content] },
        { sessionUpdate: "session_message_chunk", messageId: "msg-m", content },
        { sessionUpdate: "_vendor_update", detail: "vendor" },
      ]
      for (const update of updates) {
        emit(client, session, update)
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
      emitFuture(client, session, "future_update", "kept")
      await new Promise((resolve) => setTimeout(resolve, 20))
      emitIdle(client, session, "end_turn")
    }

    const emitTurn = async (
      client: acpV2.AgentContext,
      session: string,
      text: string,
      token: number,
    ): Promise<void> => {
      if (cancelledTokens.has(token)) return
      if (text.includes("canonical-vocabulary")) {
        turnTokens.delete(session)
        await emitVocabulary(client, session)
        return
      }
      emit(client, session, { sessionUpdate: "agent_message_chunk", messageId: "msg-echo", content: { type: "text", text: `echo: ${text}` } })
      emit(client, session, { sessionUpdate: "tool_call_update", toolCallId: "call-echo", status: "completed" })
      emit(client, session, { sessionUpdate: "usage_update", used: 12, size: 4096 })
      if (text.includes("unknown-update")) {
        emit(client, session, { sessionUpdate: "_vendor_update", detail: "vendor" })
        setTimeout(() => emitFuture(client, session, "future_update", "kept"), 20)
        await new Promise((resolve) => setTimeout(resolve, 40))
      }
      if (cancelledTokens.has(token)) return
      turnTokens.delete(session)
      emitIdle(client, session, "end_turn")
    }

    acpV2.agent()
      .onRequest("initialize", () => {
        return {
          protocolVersion: acpV2.PROTOCOL_VERSION,
          info: clientInfo,
          capabilities: mode === "v2-no-session" ? {} : { session: {} },
          authMethods: [{ type: "agent", methodId: "device", name: "Device login" }],
        }
      })
      .onRequest("session/new", () => ({ sessionId: nextSessionId(), configOptions: configOptions(), availableCommands }))
      .onRequest("session/resume", async (context) => {
        if (!createdSessions.has(context.params.sessionId)) throw acpV2.RequestError.sessionNotFound(context.params.sessionId)
        await context.client.notify("session/update", {
          sessionId: context.params.sessionId,
          update: { sessionUpdate: "state_update", state: "idle" },
        })
        return { configOptions: configOptions(), availableCommands }
      })
      .onRequest("session/set_config_option", (context) => {
        if (context.params.configId === "mode" && context.params.type === "id" && typeof context.params.value === "string") {
          configState.mode = context.params.value
        }
        if (context.params.configId === "verbose" && context.params.type === "boolean" && typeof context.params.value === "boolean") {
          configState.verbose = context.params.value
        }
        return { configOptions: configOptions() }
      })
      .onRequest("session/prompt", (context) => {
        const session = context.params.sessionId
        const text = context.params.prompt
          .filter((block): block is { type: "text"; text: string } => block.type === "text")
          .map((block) => block.text)
          .join(" ")
        messageSeq += 1
        tokenSeq += 1
        const token = tokenSeq
        if (text.includes("canonical-permission")) {
          void context.client.request("session/request_permission", {
            sessionId: session,
            title: "Allow fixture action?",
            subject: { type: "tool_call", toolCall: { toolCallId: "permission-call", title: "Fixture action" } },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "reject", name: "Reject", kind: "reject_once" },
            ],
          }).then((response) => {
            record({ method: "session/request_permission.outcome", params: response })
            turnTokens.delete(session)
            emitIdle(context.client, session, "end_turn")
          }, () => {
            turnTokens.delete(session)
            emit(context.client, session, { sessionUpdate: "state_update", state: "idle", stopReason: "error" })
          })
          return { messageId: `sdk-v2-message-${messageSeq}` }
        }
        if (!text.includes("canonical-slow")) {
          turnTokens.set(session, token)
          setTimeout(() => void emitTurn(context.client, session, text, token), 5)
        } else {
          turnTokens.set(session, token)
        }
        return { messageId: `sdk-v2-message-${messageSeq}` }
      })
      .onNotification("session/cancel", (context) => {
        const session = context.params.sessionId
        const token = turnTokens.get(session)
        if (token === undefined) return
        turnTokens.delete(session)
        cancelledTokens.add(token)
        emitIdle(context.client, session, "cancelled")
      })
      .connect(stream)
  }
}
