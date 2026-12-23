import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pkg from "../package.json"
import * as rootEntry from "../index"
import { handleInboundAcpRequest } from "../src/acp-requests"
import { resolveCrossOsEnv } from "../src/cross-os-platform"
import { PLUGIN_ID } from "../src/delegation"
import { isProprietaryClosedCli } from "../src/harness-profile"
import { detachedChildWatcherFor } from "../src/harnesses/registry"
import { ADVERTISED_INPUT_MODALITIES } from "../src/model-capabilities"
import { createAccountDirOps } from "../src/opencode/account-dir-ops"
import { startSessionMcpBridge } from "../src/opencode/mcp-bridge/server"
import { defaultAcpLogout } from "../src/opencode/oauth-signout"
import { PACKAGE_NAME, PACKAGE_VERSION } from "../src/package-version"
import { asPlainRecord } from "../src/protocol/plain-record"
import { standardDialect } from "../src/wire-dialect"

const dirs: string[] = []
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "acp-v2-48-"))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("ACP-V2-48: identity, dynamic version, modalities, and declarative decoupling", () => {
  test("exports createStewardAcpPlugin cleanly, drops createDevinPlugin, and unifies PLUGIN_ID on hmoc-steward-acp", () => {
    expect(typeof rootEntry.createStewardAcpPlugin).toBe("function")
    expect("createDevinPlugin" in rootEntry).toBe(false)
    expect(PLUGIN_ID).toBe("hmoc-steward-acp")
    expect(rootEntry.default.id).toBe(PLUGIN_ID)
    expect(PACKAGE_NAME).toBe("hmoc-steward-acp")
    expect(PACKAGE_VERSION).toBe(pkg.version)
    expect(ADVERTISED_INPUT_MODALITIES).toEqual(["text"])
  })

  test("inbound unimplemented ACP requests report hmoc-steward-acp prefix", async () => {
    const errors: Array<{ id: number | string; code: number; message: string }> = []
    const inboundCtx = {
      autoApprove: false,
      dialect: standardDialect,
      toolCallFacts: new Map(),
      fsCapabilities: { readTextFile: false, writeTextFile: false },
      respond: () => {},
      respondError: (id: number | string, code: number, message: string) => { errors.push({ id, code, message }) },
    }
    await handleInboundAcpRequest(inboundCtx, 7, "fs/read_text_file", { path: "/tmp/file.txt" })
    await handleInboundAcpRequest(inboundCtx, 8, "unknown/method", {})
    expect(errors).toEqual([
      { id: 7, code: -32601, message: "hmoc-steward-acp does not implement fs/read_text_file" },
      { id: 8, code: -32601, message: "hmoc-steward-acp does not implement unknown/method" },
    ])
  })

  test("defaultAcpLogout and MCP bridge initialize payloads carry dynamic PACKAGE_VERSION and hmoc-steward-acp clientInfo", async () => {
    const dir = tempDir()
    const capturedPath = join(dir, "captured.ndjson")
    const fakePeer = join(dir, "peer.mjs")
    await Bun.write(
      fakePeer,
      `import { createInterface } from "node:readline"
import { appendFileSync } from "node:fs"
const rl = createInterface({ input: process.stdin })
rl.on("line", (line) => {
  appendFileSync(${JSON.stringify(capturedPath)}, line + "\\n")
  const msg = JSON.parse(line)
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n")
  if (msg.method === "logout") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n")
    process.exit(0)
  }
})
`,
    )
    await defaultAcpLogout({
      argv: [process.execPath, fakePeer],
      cwd: dir,
      env: {},
      timeoutMs: 3_000,
    })
    const frames = readFileSync(capturedPath, "utf8").trim().split("\n").map((line) => asPlainRecord(JSON.parse(line)))
    expect(frames[0]?.method).toBe("initialize")
    expect(asPlainRecord(frames[0]?.params)?.clientInfo).toEqual({ name: "hmoc-steward-acp", version: pkg.version })
    expect(frames[1]?.method).toBe("logout")

    const bridge = await startSessionMcpBridge({
      parentSessionID: "ses_parent",
      harnessProviderID: "devin",
      internalAgent: "devin-delegate",
      resolveBridge: () => true,
      subagentPort: {
        listAgents: async () => [],
        executeSubagent: async () => ({ sessionID: "ses_child", status: "completed", output: "ok" }),
      },
    })
    try {
      const response = await fetch(bridge.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${bridge.token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }),
      })
      const body: unknown = await response.json()
      expect(asPlainRecord(asPlainRecord(body)?.result)?.serverInfo).toEqual({
        name: "hivemind-steward-opencode-bridge",
        version: pkg.version,
      })
    } finally {
      await bridge.close()
    }
  })

  test("declarative decoupling resolves proprietary CLI aliases, detached child watchers, and API-key bootstrap settings without per-id branches", async () => {
    expect(isProprietaryClosedCli("antigravity")).toBe(true)
    expect(isProprietaryClosedCli("agy")).toBe(true)
    expect(isProprietaryClosedCli("claude-acp")).toBe(false)

    expect(
      detachedChildWatcherFor("antigravity", { accountDirFor: () => undefined, extraArgsFor: () => undefined }),
    ).toBeDefined()
    expect(
      detachedChildWatcherFor("devin", { accountDirFor: () => undefined, extraArgsFor: () => undefined }),
    ).toBeUndefined()
    expect(
      detachedChildWatcherFor("toString", { accountDirFor: () => undefined, extraArgsFor: () => undefined }),
    ).toBeUndefined()

    const root = tempDir()
    const ops = createAccountDirOps({
      osEnv: resolveCrossOsEnv({ env: process.env }),
      accountsRoot: root,
      caller: "acp-v2-48-test",
    })
    const agyAccountDir = await ops.ensureIsolatedAccountDir("antigravity", "acct_1")
    await ops.writeApiKeyBootstrapSettings("antigravity", agyAccountDir)
    const written: unknown = JSON.parse(readFileSync(join(agyAccountDir, "antigravity-acp", "settings.json"), "utf8"))
    expect(written).toEqual({ modelProvider: "gemini" })

    const devinAccountDir = await ops.ensureIsolatedAccountDir("devin", "acct_1")
    await ops.writeApiKeyBootstrapSettings("devin", devinAccountDir)
    await expect(ops.writeApiKeyBootstrapSettings("antigravity", root)).rejects.toThrow(/outside Steward-owned account directory/)
  })
})
