import { describe, expect, test } from "bun:test"
import { HarnessContractError, defineHarnessAdapter } from "../../src/core/harness-contract"
import type { HarnessHost } from "../../src/core/harness-contract"
import type {
  CanonicalHostCreateTerminalRequest,
  CanonicalHostReadTextFileRequest,
  CanonicalHostTerminalRequest,
  CanonicalHostWriteTextFileRequest,
} from "../../src/protocol/canonical"

const host = {
  readTextFile: async (request: CanonicalHostReadTextFileRequest) => ({ content: `read:${request.path}` }),
  writeTextFile: async (request: CanonicalHostWriteTextFileRequest) => {
    expect(request.content).toBe("written")
  },
  createTerminal: async (request: CanonicalHostCreateTerminalRequest) => ({ terminalId: `term:${request.command}` }),
  terminalOutput: async (request: CanonicalHostTerminalRequest) => ({
    output: `output:${request.terminalId}`,
    truncated: false,
    exitStatus: null,
  }),
  waitForTerminalExit: async (request: CanonicalHostTerminalRequest) => ({
    exitCode: request.terminalId === "term:echo" ? 0 : null,
    signal: null,
  }),
  killTerminal: async (request: CanonicalHostTerminalRequest) => {
    expect(request.terminalId).toBe("term:echo")
  },
  releaseTerminal: async (request: CanonicalHostTerminalRequest) => {
    expect(request.terminalId).toBe("term:echo")
  },
} satisfies HarnessHost

describe("HarnessHost port", () => {
  test("composes the seven neutral canonical host callbacks", async () => {
    const callbackNames = [
      "readTextFile",
      "writeTextFile",
      "createTerminal",
      "terminalOutput",
      "waitForTerminalExit",
      "killTerminal",
      "releaseTerminal",
    ] as const

    for (const name of callbackNames) expect(typeof host[name]).toBe("function")

    expect(await host.readTextFile({ sessionId: "session-1", path: "/workspace/file.txt" })).toEqual({
      content: "read:/workspace/file.txt",
    })
    await host.writeTextFile({ sessionId: "session-1", path: "/workspace/file.txt", content: "written" })
    expect(await host.createTerminal({ sessionId: "session-1", command: "echo" })).toEqual({
      terminalId: "term:echo",
    })
    expect(await host.terminalOutput({ sessionId: "session-1", terminalId: "term:echo" })).toEqual({
      output: "output:term:echo",
      truncated: false,
      exitStatus: null,
    })
    expect(await host.waitForTerminalExit({ sessionId: "session-1", terminalId: "term:echo" })).toEqual({
      exitCode: 0,
      signal: null,
    })
    await host.killTerminal({ sessionId: "session-1", terminalId: "term:echo" })
    await host.releaseTerminal({ sessionId: "session-1", terminalId: "term:echo" })
  })
})

describe("HarnessAdapter declaration", () => {
  test("accepts a declarative adapter and freezes it", () => {
    const adapter = defineHarnessAdapter({ id: "devin", displayName: "Devin", wireProtocol: 1 })

    expect(adapter).toEqual({ id: "devin", displayName: "Devin", wireProtocol: 1 })
    expect(Object.isFrozen(adapter)).toBe(true)
  })

  test("rejects an adapter that is not an object", () => {
    expect(() => defineHarnessAdapter(null)).toThrow(HarnessContractError)
    expect(() => defineHarnessAdapter("devin")).toThrow(HarnessContractError)
  })

  test("rejects an invalid harness id", () => {
    expect(() => defineHarnessAdapter({ id: "", displayName: "Devin", wireProtocol: 1 })).toThrow(
      HarnessContractError,
    )
    expect(() => defineHarnessAdapter({ id: "Devin", displayName: "Devin", wireProtocol: 1 })).toThrow(
      HarnessContractError,
    )
    expect(() => defineHarnessAdapter({ id: "devin acp", displayName: "Devin", wireProtocol: 1 })).toThrow(
      HarnessContractError,
    )
  })

  test("rejects an empty display name", () => {
    expect(() => defineHarnessAdapter({ id: "devin", displayName: " ", wireProtocol: 1 })).toThrow(
      HarnessContractError,
    )
  })

  test("rejects an unsupported wire protocol", () => {
    expect(() => defineHarnessAdapter({ id: "devin", displayName: "Devin", wireProtocol: 3 })).toThrow(
      HarnessContractError,
    )
    expect(() => defineHarnessAdapter({ id: "devin", displayName: "Devin", wireProtocol: "2" })).toThrow(
      HarnessContractError,
    )
  })
})
