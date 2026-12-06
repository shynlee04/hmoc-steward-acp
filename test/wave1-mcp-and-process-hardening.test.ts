// Wave 1 hardening: MCP boundary refusal (CS-SEC-02 / CS-SEAM-02) and the
// cross-OS process primitive (CS-SEC-04). Every process effect is injected;
// no real process is spawned or signalled.
import { describe, expect, test } from "bun:test"
import { resolveSanitizedMcpServers } from "../src/acp-session-core"
import { normalizeSpawnArgv, resolveCrossOsEnv, terminateSubprocess } from "../src/cross-os-platform"
import type { PlatformIo } from "../src/cross-os-platform"

const httpCapability = { http: true } as const
const allRemoteCapabilities = { http: true, sse: true } as const

const remoteServer = (url: unknown, capabilities: { readonly http?: boolean; readonly sse?: boolean } = httpCapability) =>
  resolveSanitizedMcpServers([{ name: "remote", type: "http", url }], capabilities)

const stdioServer = (env: unknown, capabilities?: { readonly omitStdio?: boolean }) =>
  resolveSanitizedMcpServers([{ name: "fs", command: "mcp-fs", env }], capabilities)

const httpServerWithHeaders = (headers: unknown) =>
  resolveSanitizedMcpServers(
    [{ name: "web", type: "http", url: "https://mcp.example.com/x", headers }],
    httpCapability,
  )

describe("MCP server boundary sanitization (WF-20 / CS-SEC-02)", () => {
  test("remote URLs refuse raw whitespace, control characters, credentials, non-http(s) protocols, and unparsable text", () => {
    for (const url of [
      "https://mcp.example.com/a b",
      "https://mcp.example.com/a\tb",
      "https://mcp.example.com/a\nb",
      "https://mcp.example.com/a\0b",
      " https://mcp.example.com/x",
      "https://user:pass@mcp.example.com/x",
      "https://user@mcp.example.com/x",
      "ftp://mcp.example.com/x",
      "file:///etc/passwd",
      "https://",
      "http://[::1",
    ]) {
      expect(remoteServer(url).kind, url).toBe("invalid")
    }
    // An SSE entry owns the same URL boundary.
    expect(
      resolveSanitizedMcpServers(
        [{ name: "events", type: "sse", url: "https://mcp.example.com/a b" }],
        allRemoteCapabilities,
      ).kind,
    ).toBe("invalid")
  })

  test("valid http(s) URLs pass unchanged through the sanitizer", () => {
    for (const url of ["https://mcp.example.com/x", "http://127.0.0.1:8123/mcp", "HTTPS://MCP.EXAMPLE.COM/x"]) {
      const result = remoteServer(url)
      expect(result.kind, url).toBe("ok")
      if (result.kind === "ok") {
        expect(result.servers[0]).toEqual({ type: "http", name: "remote", url, headers: [] })
      }
    }
  })

  test("http header names must be RFC 7230 tokens and names/values refuse CR, LF, NUL, and control characters", () => {
    expect(httpServerWithHeaders([{ name: "X-Trace", value: "ok" }]).kind).toBe("ok")
    expect(httpServerWithHeaders({ "X_Api-Key.1": "ok" }).kind).toBe("ok")
    for (const headers of [
      [{ name: "X-Trace", value: "a\r\nX-Injected: 1" }],
      [{ name: "X-Trace", value: "a\0b" }],
      [{ name: "X-Trace", value: "a\u0001b" }],
      [{ name: "X Trace", value: "v" }],
      [{ name: "X:Trace", value: "v" }],
      [{ name: "X\u0007Trace", value: "v" }],
      { "Bad Header": "v" },
      { "X-Trace": "a\nb" },
    ]) {
      expect(httpServerWithHeaders(headers).kind).toBe("invalid")
    }
  })

  test("env names refuse empty, '=', CR, LF, NUL, and control characters; values refuse control characters", () => {
    expect(stdioServer([{ name: "SAFE_KEY", value: "v" }]).kind).toBe("ok")
    expect(stdioServer({ SAFE_KEY: "v" }).kind).toBe("ok")
    for (const env of [
      [{ name: "A=B", value: "v" }],
      [{ name: "A\nB", value: "v" }],
      [{ name: "A\0B", value: "v" }],
      [{ name: "A\u0001B", value: "v" }],
      [{ name: "A", value: "x\ny" }],
      [{ name: "A", value: "x\0y" }],
      { "A=B": "v" },
      { A: "x\ty" },
    ]) {
      expect(stdioServer(env).kind).toBe("invalid")
    }
  })

  test("malformed stdio entries refuse before omitStdio can silently drop them", () => {
    expect(resolveSanitizedMcpServers([{ name: "s", command: "" }], { omitStdio: true }).kind).toBe("invalid")
    expect(resolveSanitizedMcpServers([{ name: "s", command: "node", args: [1] }], { omitStdio: true }).kind).toBe("invalid")
    expect(
      resolveSanitizedMcpServers([{ name: "s", command: "node", env: { "A=B": "v" } }], { omitStdio: true }).kind,
    ).toBe("invalid")
    expect(
      resolveSanitizedMcpServers(
        [
          { name: "stdio", command: "node", args: ["server.js"] },
          { name: "remote", type: "http", url: "https://mcp.example.com/x" },
        ],
        { http: true, omitStdio: true },
      ),
    ).toEqual({
      kind: "ok",
      servers: [{ type: "http", name: "remote", url: "https://mcp.example.com/x", headers: [] }],
    })
  })
})

const winCtx = () =>
  resolveCrossOsEnv({
    platform: "win32",
    arch: "x64",
    env: { USERPROFILE: "C:\\u", ComSpec: "C:\\Win\\cmd.exe", HOME: "/u" },
  })

const verifiedWinCmdIo = (allowedPaths: readonly string[]): PlatformIo => {
  const allowed = new Set(allowedPaths.map((candidate) => candidate.toLowerCase()))
  const refuse = (filePath: string) => {
    if (!allowed.has(filePath.toLowerCase())) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
  }
  return {
    stat: (filePath) => {
      refuse(filePath)
      return {
        isFile: () => true,
        isDirectory: () => false,
        isSymbolicLink: () => false,
        isFIFO: () => false,
        isSocket: () => false,
        isBlockDevice: () => false,
        isCharacterDevice: () => false,
        mode: 0o100755,
      }
    },
    readHead: (filePath) => {
      refuse(filePath)
      return new Uint8Array([0x4d, 0x5a, 0x90, 0x00])
    },
  }
}

describe("cross-OS process hardening (CS-SEC-04)", () => {
  test("quoted cmd.exe argv keeps & | < > ^ ( ) literal and only breaks out for % and !", () => {
    const ctx = winCtx()
    const io = verifiedWinCmdIo(["C:\\Win\\cmd.exe"])
    const result = normalizeSpawnArgv(
      ["C:\\bin\\tool.cmd", "x & | < > ^ ( ) %PATH% !VAR!", "a&b c|d", "hello&calc.exe"],
      ctx,
      io,
    )
    expect(result.slice(0, 4)).toEqual(["C:\\Win\\cmd.exe", "/d", "/s", "/c"])
    expect(result.slice(4)).toEqual([
      "C:\\bin\\tool.cmd",
      '"x & | < > ^ ( ) "^%"PATH"^%" "^!"VAR"^!""',
      '"a&b c|d"',
      "hello^&calc.exe",
    ])
  })

  test("an embedded quote closes cmd.exe quoting, so later metacharacters are caret-escaped and cannot split the command", () => {
    const ctx = winCtx()
    const io = verifiedWinCmdIo(["C:\\Win\\cmd.exe"])
    const result = normalizeSpawnArgv(
      ["C:\\bin\\tool.cmd", 'a"&calc.exe', 'a" & calc.exe', "a \\%PATH%", "a b & c | d"],
      ctx,
      io,
    )
    expect(result.slice(5)).toEqual([
      '"a\\"^&calc.exe"',
      '"a\\" ^& calc.exe"',
      '"a \\\\"^%"PATH"^%""',
      '"a b & c | d"',
    ])
    expect(() => normalizeSpawnArgv(["C:\\bin\\tool.cmd", 'a"\ncmd'], ctx, io)).toThrow(/disallowed control character/i)
  })

  test("an alive-owned group stops its 15ms poll loop once terminateSubprocess settles", async () => {
    let polls = 0
    const receipt = await terminateSubprocess(
      {
        pid: 4242,
        exited: new Promise<number>(() => {}),
        stdin: { end: () => {} },
        kill: () => {},
      },
      {
        graceMs: 15,
        stageMs: 20,
        settleMs: 10,
        ctx: { platform: "darwin" },
        processGroupId: 4242,
        probeGroup: () => {
          polls += 1
          return "alive" as const
        },
        probePid: () => "dead" as const,
        signalGroup: () => {},
        signalPid: () => {},
        listGroupMembers: async () => [4401],
      },
    )
    expect(receipt).toEqual({ cleared: false, escalated: true, survivors: [4401], reason: "survivors" })
    const settledPolls = polls
    await Bun.sleep(80)
    expect(polls).toBe(settledPolls)
  }, 10_000)
})
