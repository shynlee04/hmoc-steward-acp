import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Server as HttpServer, type IncomingMessage, type ServerResponse } from "node:http"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { evaluateGovernedArtifactUpgrade } from "../src/core/artifact-upgrade"
import { readArtifactIdentity, realPathOf } from "../src/cross-os-platform"
import { prepareProfileEngine } from "../src/engine-launch"
import { qualificationVerifierFor } from "../src/harnesses/registry"
import { buildSyntheticTrustedQualification } from "./support/acp-v2-70-peers"
import { antigravityProfile } from "../src/harness-antigravity"
import { claudeAcpProfile } from "../src/harness-profile"
import { classifyOpenCodeHostVersion, verdictOf } from "../src/host-detect-fold.mjs"
import type { AcpBinaryProvenance } from "../src/launch-resolution"
import { BINDING_PREFIX, readSessionBindingDocument } from "../src/opencode/provider-adapter"
import type { OpenCodeSubagentCallInput } from "../src/opencode/provider-types"
import {
  BAD_CONTENT_TYPES,
  bindTestLoopbackServer,
  cleanupLeftoverPoolBag,
  createMinimalV1Bag,
  deferred,
  getPoolBag,
  getPoolGate,
  importDistinctPoolModule,
  installTrampolineCounter,
  isFunction,
  isRecord,
  makeEchoPoolRoute,
  openStagedBodyRequest,
  parseToolJson,
  postMcp,
  postRawLoopback,
  probeBagExitOrder,
  rawLoopbackRequest,
  routeIdFromUrl,
  runInvalidAddressBindProbe,
  runPoolExitChildProbe,
  runPooledBatchCalls,
  setPoolBag,
  setPoolGate,
  setupDelayedIncompatibleDrainBag,
  startBlockingExecBridge,
  startSimpleBridge,
  startSnapshotServerBridge,
  withTimeout,
} from "./support/acp-v2-62-pool-helpers"
import {
  MANAGED_CELLAR_UPGRADE_CASES,
  SIX_OS_SYMLINK_CLIENT_FS_MATRIX,
  cleanupTrackedDirs,
  collectStreamParts,
  makeCellarTurnCalls,
  makeInstallerSandbox,
  makeMemoryStore,
  makeTestDriver,
  makeVirtualFsIo,
  readWireMessages,
  readWireMethods,
  writeForkCapableAcpBin,
} from "./support/acp-v2-62-cross-os-helpers"
import {
  MANDATORY_WORKFLOW_SUPPORT_FRAGMENTS,
  T62_DOCS_NEGATIVE_MUTATIONS,
  auditMutatedDocsTree,
  auditT62DocsAndAnchors,
  extractGitHubHeadingSlugs,
  extractWorkflowSupportFragmentsFromText,
} from "./support/acp-v2-62-docs-anchors"
import { INSTALLER_TIMEOUT_MS } from "./support/timeouts"

const cleanups: Array<() => void | Promise<void>> = []
const trackedDirs: string[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  await cleanupLeftoverPoolBag()
  cleanupTrackedDirs(trackedDirs)
})

describe("ACP-V2-62 T62-A: Shared process-scoped loopback MCP bridge pool", () => {
  test("1. multiplexes 55 simultaneous routes on 1 loopback TCP socket with wake-once 2-tool surface, JSON/SSE, and closes socket on last route close", async () => {
    const exitListenersBefore = process.listenerCount("exit")
    const routeCount = 55
    const execCalls = new Map<string, OpenCodeSubagentCallInput[]>()

    const bridges = await Promise.all(
      Array.from({ length: routeCount }, (_, i) => {
        const label = `r${i}`
        return startSimpleBridge(label, {
          withCancel: true,
          onExecute: async (input) => {
            const list = execCalls.get(label) ?? []
            list.push(input)
            execCalls.set(label, list)
            return { sessionID: `ses_child_${label}`, status: "running", output: `running:${label}` }
          },
        })
      }),
    )
    cleanups.push(async () => {
      await Promise.all(bridges.map((b) => b.close()))
    })

    const ports = new Set(bridges.map((b) => b.port))
    expect(ports.size).toBe(1)
    const sharedPort = bridges[0]?.port ?? 0
    expect(sharedPort).toBeGreaterThan(0)

    const routeIds = new Set(bridges.map((b) => routeIdFromUrl(b.url)))
    expect(routeIds.size).toBe(routeCount)
    expect(routeIds.has("")).toBe(false)

    const tokens = new Set(bridges.map((b) => b.token))
    expect(tokens.size).toBe(routeCount)
    for (const token of tokens) expect(token).toMatch(/^[a-f0-9]{64}$/)

    const bag = getPoolBag()
    expect(isRecord(bag)).toBe(true)
    if (isRecord(bag)) {
      expect(bag["version"]).toBe(1)
      expect(bag["port"]).toBe(sharedPort)
      expect(bag["routes"] instanceof Map ? bag["routes"].size : -1).toBe(routeCount)
      const server = bag["server"]
      expect(isRecord(server) && server["listening"] === true).toBe(true)
    }
    expect(process.listenerCount("exit")).toBe(exitListenersBefore + 1)

    const firstInit = await postMcp(bridges[0]!.url, bridges[0]!.token, {
      jsonrpc: "2.0",
      id: "init-0",
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    })
    expect(firstInit.status).toBe(200)
    const initInstr =
      isRecord(firstInit.json) && isRecord(firstInit.json["result"]) && typeof firstInit.json["result"]["instructions"] === "string"
        ? firstInit.json["result"]["instructions"]
        : ""
    expect(initInstr).toContain("opencode_subagent")
    expect(initInstr).toContain("opencode_subagent_cancel")
    expect(initInstr).toContain("<background-result")
    expect(initInstr).not.toContain("opencode_subagent_wait")

    const results = await runPooledBatchCalls(bridges)

    for (const { i, label, useSse, listRes, callRes } of results) {
      expect(listRes.status).toBe(200)
      const tools =
        isRecord(listRes.json) && isRecord(listRes.json["result"]) && Array.isArray(listRes.json["result"]["tools"])
          ? listRes.json["result"]["tools"].filter(isRecord)
          : []
      expect(tools.map((t) => t["name"])).toEqual(["opencode_subagent", "opencode_subagent_cancel"])
      const launchDesc = typeof tools[0]?.["description"] === "string" ? tools[0]["description"] : ""
      expect(launchDesc).toContain(`@helper-${label}`)

      expect(callRes.status).toBe(200)
      expect(callRes.raw).not.toContain(": keepalive")
      if (useSse) {
        expect(callRes.contentType).toBe("text/event-stream; charset=utf-8")
        expect(callRes.raw.startsWith("event: message\ndata: ")).toBe(true)
        expect(callRes.raw.endsWith("\n\n")).toBe(true)
        const ssePayload: unknown = JSON.parse(callRes.raw.slice("event: message\ndata: ".length).trim())
        expect(isRecord(ssePayload) && ssePayload["id"] === `call-${i}`).toBe(true)
        const parsedTool = parseToolJson(ssePayload)
        expect(parsedTool.isError).toBe(false)
        expect(parsedTool.parsed).toEqual({ sessionID: `ses_child_${label}`, status: "running", output: `running:${label}` })
      } else {
        expect(callRes.contentType).toContain("application/json")
        const parsedTool = parseToolJson(callRes.json)
        expect(parsedTool.isError).toBe(false)
        expect(parsedTool.parsed).toEqual({ sessionID: `ses_child_${label}`, status: "running", output: `running:${label}` })
      }

      const calls = execCalls.get(label) ?? []
      expect(calls.length).toBe(1)
      expect(calls[0]?.parentSessionID).toBe(`ses_parent_${label}`)
      expect(calls[0]?.background).toBe(true)
    }

    await Promise.all(bridges.slice(0, routeCount - 1).map((b) => b.close()))
    const lastBridge = bridges[routeCount - 1]!
    const stillAlive = await postMcp(lastBridge.url, lastBridge.token, { jsonrpc: "2.0", id: "alive-last", method: "ping" })
    expect(stillAlive.status).toBe(200)
    expect(process.listenerCount("exit")).toBe(exitListenersBefore + 1)

    await lastBridge.close()
    expect(getPoolBag()).toBeUndefined()
    expect(process.listenerCount("exit")).toBe(exitListenersBefore)
    await expect(
      postRawLoopback(sharedPort, `/mcp/${routeIdFromUrl(lastBridge.url)}`, lastBridge.token, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })),
    ).rejects.toThrow()
  })

  test("2. enforces per-route Bearer tokens, token-theft isolation, URL/Host/Origin guards, method and strict Content-Type guards", async () => {
    let routeBInvocations = 0
    const bridgeA = await startSimpleBridge("guardA")
    const bridgeB = await startSimpleBridge("guardB", {
      onExecute: async () => {
        routeBInvocations += 1
        return { sessionID: "ses_b", status: "running", output: "b" }
      },
    })
    cleanups.push(() => bridgeA.close(), () => bridgeB.close())

    expect(bridgeA.port).toBe(bridgeB.port)
    const port = bridgeA.port
    const routeA = routeIdFromUrl(bridgeA.url)
    const routeB = routeIdFromUrl(bridgeB.url)
    const pingBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })

    expect((await postMcp(bridgeB.url, bridgeB.token, { jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: null })).status).toBe(401)
    expect((await postMcp(bridgeB.url, bridgeB.token, { jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: `Basic ${bridgeB.token}` })).status).toBe(401)
    const crossRouteTheft = await postMcp(bridgeB.url, bridgeA.token, {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "opencode_subagent", arguments: { agent: "helper-guardB", prompt: "stolen" } },
    })
    expect(crossRouteTheft.status).toBe(401)
    expect(routeBInvocations).toBe(0)

    expect((await postMcp(`http://127.0.0.1:${port}/mcp/deadbeefdeadbeefdeadbeefdeadbeef`, bridgeA.token, { jsonrpc: "2.0", id: 3, method: "ping" })).status).toBe(404)
    for (const badPath of ["/", "/mcp", "/mcp/", `/mcp/${routeA}/extra`]) {
      expect((await postRawLoopback(port, badPath, bridgeA.token, pingBody)).status).toBe(404)
    }
    for (const badUrlPath of [
      `/mcp/${routeA}/../${routeB}`, `/mcp/./${routeA}`, `/mcp/${routeA}%2f..%2f${routeB}`,
      `/mcp/${routeA}%2e%2e`, `/mcp/${routeA}?token=${bridgeA.token}`, `/mcp//${routeA}`,
    ]) {
      expect((await postRawLoopback(port, badUrlPath, bridgeA.token, pingBody)).status).toBe(400)
    }
    expect((await postRawLoopback(port, `/mcp/${routeA}`, bridgeA.token, pingBody, { host: "evil.example:9999" })).status).toBe(403)
    expect((await postRawLoopback(port, `/mcp/${routeA}`, bridgeA.token, pingBody, { origin: "https://evil.example" })).status).toBe(403)

    const getRes = await postMcp(bridgeA.url, bridgeA.token, "", { method: "GET" })
    expect(getRes.status).toBe(405)
    expect(getRes.allow).toBe("POST")
    expect(
      (await rawLoopbackRequest({ port, method: "POST", path: `/mcp/${routeA}`, headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${bridgeA.token}` }, body: pingBody })).status,
    ).toBe(415)
    for (const badCt of BAD_CONTENT_TYPES) {
      expect((await postMcp(bridgeA.url, bridgeA.token, { jsonrpc: "2.0", id: 4, method: "ping" }, { contentType: badCt })).status).toBe(415)
    }
    expect((await postMcp(bridgeA.url, bridgeA.token, { jsonrpc: "2.0", id: 5, method: "ping" }, { contentType: "application/json; charset=UTF-8" })).status).toBe(200)
    expect((await postMcp(bridgeA.url, bridgeA.token, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202)
  })

  test("3. isolates per-route cancelInFlight and close so aborting or closing route A never disturbs route B", async () => {
    const slotA = await startBlockingExecBridge("isoA", cleanups)
    const slotB = await startBlockingExecBridge("isoB", cleanups, { waitForRelease: true })
    const callA = postMcp(slotA.bridge.url, slotA.bridge.token, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "opencode_subagent", arguments: { agent: "helper-isoA", prompt: "workA" } },
    })
    const callB = postMcp(slotB.bridge.url, slotB.bridge.token, {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "opencode_subagent", arguments: { agent: "helper-isoB", prompt: "workB" } },
    })
    await Promise.all([slotA.entered, slotB.entered])

    slotA.bridge.cancelInFlight?.(new Error("cancel-a-1"))
    slotA.bridge.cancelInFlight?.(new Error("cancel-a-2"))
    expect((await callA).status).toBe(200)
    expect(slotA.getState().signal?.aborted).toBe(true)
    expect(slotA.getState().abortCount).toBe(1)
    expect(slotB.getState().signal?.aborted).toBe(false)
    expect(slotB.getState().abortCount).toBe(0)

    await slotA.bridge.close()
    expect((await postMcp(slotA.bridge.url, slotA.bridge.token, { jsonrpc: "2.0", id: 3, method: "ping" })).status).toBe(404)
    expect(slotB.getState().signal?.aborted).toBe(false)

    slotB.release()
    const resB = await callB
    expect(resB.status).toBe(200)
    expect(parseToolJson(resB.json).parsed).toEqual({ sessionID: "ses_isoB_ok", status: "running", output: "ok-isoB" })
  })

  test("4. compatible hot refresh updates poolBag.impl in place via permanent trampoline across snapshots without rebinding or leaking listeners", async () => {
    const exitListenersBefore = process.listenerCount("exit")
    const bridgeA = await startSimpleBridge("snapA")
    cleanups.push(() => bridgeA.close())

    const bag = getPoolBag()
    expect(isRecord(bag)).toBe(true)
    if (!isRecord(bag)) return
    const implA = bag["impl"]
    const serverA = bag["server"]
    const stamp = Date.now()

    const bridgeB = await startSnapshotServerBridge(`t62a_compat_b_${stamp}`, "snapB")
    cleanups.push(() => bridgeB.close())

    expect(getPoolBag()).toBe(bag)
    expect(bag["server"]).toBe(serverA)
    expect(bridgeB.port).toBe(bridgeA.port)
    expect(bag["impl"]).not.toBe(implA)
    expect(process.listenerCount("exit")).toBe(exitListenersBefore + 1)

    const counter = installTrampolineCounter(bag)

    expect((await postMcp(bridgeA.url, bridgeA.token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200)
    expect((await postMcp(bridgeB.url, bridgeB.token, { jsonrpc: "2.0", id: 2, method: "ping" })).status).toBe(200)
    expect(counter.getHits()).toBe(2)

    const bridgeC = await startSnapshotServerBridge(`t62a_compat_c_${stamp}`, "snapC")
    cleanups.push(() => bridgeC.close())

    expect((await postMcp(bridgeA.url, bridgeA.token, { jsonrpc: "2.0", id: 3, method: "ping" })).status).toBe(200)
    expect((await postMcp(bridgeC.url, bridgeC.token, { jsonrpc: "2.0", id: 4, method: "ping" })).status).toBe(200)
    expect(counter.getHits()).toBe(2)
    expect(process.listenerCount("exit")).toBe(exitListenersBefore + 1)

    await bridgeA.close()
    await bridgeB.close()
    expect(bag["routes"] instanceof Map ? bag["routes"].size : -1).toBe(1)
    await bridgeC.close()
    expect(getPoolBag()).toBeUndefined()
    expect(process.listenerCount("exit")).toBe(exitListenersBefore)
  })

  test("5. drains and rebinds cleanly on incompatible/downgraded bag versions while preserving compatible minimal v1 downgrade safety", async () => {
    const exitListenersBefore = process.listenerCount("exit")

    const v2 = await bindTestLoopbackServer()
    let v2RouteClosed = 0
    const v2Exit = () => {}
    process.once("exit", v2Exit)
    setPoolBag({
      version: 2,
      server: v2.server,
      port: v2.port,
      routes: new Map([
        ["future_route", { routeId: "future_route", token: "f".repeat(64), handleRequest: async () => {}, closeRoute: () => { v2RouteClosed += 1 } }],
      ]),
      sockets: v2.sockets,
      closing: undefined,
      impl: { handleRequest: async () => {} },
      exitListener: v2Exit,
    })

    const reboundFromV2 = await startSimpleBridge("reboundV2")
    cleanups.push(() => reboundFromV2.close())
    expect(v2RouteClosed).toBe(1)
    expect(v2.server.listening).toBe(false)
    expect(process.listenerCount("exit")).toBe(exitListenersBefore + 1)
    expect(reboundFromV2.port).not.toBe(v2.port)
    expect((await postMcp(reboundFromV2.url, reboundFromV2.token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200)
    await reboundFromV2.close()
    expect(getPoolBag()).toBeUndefined()
    expect(process.listenerCount("exit")).toBe(exitListenersBefore)

    const v0 = await bindTestLoopbackServer()
    setPoolBag({ version: 0, server: v0.server, port: v0.port, routes: new Map(), closing: undefined, impl: {} })
    const reboundFromV0 = await startSimpleBridge("reboundV0")
    cleanups.push(() => reboundFromV0.close())
    expect(v0.server.listening).toBe(false)
    expect(reboundFromV0.port).not.toBe(v0.port)
    expect((await postMcp(reboundFromV0.url, reboundFromV0.token, { jsonrpc: "2.0", id: 2, method: "ping" })).status).toBe(200)
    await reboundFromV0.close()
    expect(getPoolBag()).toBeUndefined()

    const minimal = await createMinimalV1Bag()
    setPoolBag(minimal.bag)

    const compatBridge = await startSimpleBridge("compatMinimal")
    cleanups.push(() => compatBridge.close())
    expect(compatBridge.port).toBe(minimal.port)
    expect(getPoolBag()).toBe(minimal.bag)
    expect((await postMcp(compatBridge.url, compatBridge.token, { jsonrpc: "2.0", id: 3, method: "ping" })).status).toBe(200)

    const currentImpl = minimal.bag["impl"]
    if (isRecord(currentImpl) && isFunction(currentImpl["handleRequest"])) {
      minimal.bag["impl"] = { handleRequest: currentImpl["handleRequest"] }
    }
    minimal.routes.set("legacy_peer_route", {
      routeId: "legacy_peer_route",
      token: "a".repeat(64),
      handleRequest: async (_req: IncomingMessage, res: ServerResponse) => {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 9, result: {} }))
      },
    })

    await compatBridge.close()
    expect(minimal.server.listening).toBe(true)
    expect(minimal.routes.has("legacy_peer_route")).toBe(true)
    expect((await postMcp(`http://127.0.0.1:${minimal.port}/mcp/legacy_peer_route`, "a".repeat(64), { jsonrpc: "2.0", id: 9, method: "ping" })).status).toBe(200)

    minimal.routes.delete("legacy_peer_route")
    const cleanupBridge = await startSimpleBridge("compatCleanup")
    expect(cleanupBridge.port).toBe(minimal.port)
    await cleanupBridge.close()
    expect(minimal.server.listening).toBe(false)
    expect(getPoolBag()).toBeUndefined()
    expect(process.listenerCount("exit")).toBe(exitListenersBefore)
  })

  test("6. race-free last-close vs concurrent reopen and idempotent double close leave zero torn routes or listener leaks", async () => {
    const exitListenersBefore = process.listenerCount("exit")

    for (let iter = 0; iter < 20; iter += 1) {
      const bridgeA = await startSimpleBridge(`raceA_${iter}`)
      const oldPort = bridgeA.port
      const oldUrl = bridgeA.url
      const oldToken = bridgeA.token

      const [, bridgeB] = await Promise.all([bridgeA.close(), startSimpleBridge(`raceB_${iter}`)])
      await Promise.all([bridgeA.close(), bridgeA.close()])

      const bag = getPoolBag()
      expect(isRecord(bag)).toBe(true)
      if (isRecord(bag)) {
        expect(bag["routes"] instanceof Map ? bag["routes"].size : -1).toBe(1)
        const server = bag["server"]
        expect(isRecord(server) && server["listening"] === true).toBe(true)
      }

      expect((await postMcp(bridgeB.url, bridgeB.token, { jsonrpc: "2.0", id: iter, method: "ping" })).status).toBe(200)

      if (bridgeB.port === oldPort) {
        expect((await postMcp(oldUrl, oldToken, { jsonrpc: "2.0", id: 999, method: "ping" })).status).toBe(404)
      } else {
        await expect(
          postRawLoopback(oldPort, `/mcp/${routeIdFromUrl(oldUrl)}`, oldToken, JSON.stringify({ jsonrpc: "2.0", id: 999, method: "ping" })),
        ).rejects.toThrow()
      }

      await bridgeB.close()
      expect(getPoolBag()).toBeUndefined()
      expect(process.listenerCount("exit")).toBe(exitListenersBefore)
    }
  })

  test("7. process teardown aborts in-flight routes, closes shared listener idempotently, and exits cleanly without hanging or leaking listeners", async () => {
    const exitListenersBefore = process.listenerCount("exit")
    const slot = await startBlockingExecBridge("teardown", cleanups)
    const inFlight = postMcp(slot.bridge.url, slot.bridge.token, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "opencode_subagent", arguments: { agent: "helper-teardown", prompt: "hang" } },
    }).catch(() => undefined)
    await slot.entered

    const bag = getPoolBag()
    expect(isRecord(bag)).toBe(true)
    if (!isRecord(bag)) return
    const exitListener = bag["exitListener"]
    expect(isFunction(exitListener)).toBe(true)
    if (!isFunction(exitListener)) return

    Reflect.apply(process.off, process, ["exit", exitListener])
    exitListener(0)
    exitListener(0)
    await inFlight

    expect(slot.getState().signal?.aborted).toBe(true)
    expect(isRecord(bag["server"]) && bag["server"]["listening"] === false).toBe(true)
    expect(getPoolBag()).toBeUndefined()
    expect(process.listenerCount("exit")).toBe(exitListenersBefore)

    const childProbe = await runPoolExitChildProbe()
    expect(childProbe.exitCode).toBe(0)
    expect(childProbe.stdout).toMatch(/^OK:\d+$/)
  })

  test("8. mid-request route close during readBody or listAgents with live sibling promptly ends non-aborted response with 404 close while keeping sibling JSON/SSE healthy", async () => {
    const sibling = await startSimpleBridge("liveSib", { withCancel: true })
    const bridgeRead = await startSimpleBridge("midRead")
    const bridgeReadStall = await startSimpleBridge("midReadStall")
    const listEntered = deferred<void>()
    const listRelease = deferred<void>()
    const bridgeList = await startSimpleBridge("midList", {
      onListAgents: async () => {
        listEntered.resolve()
        await listRelease.promise
        return [{ id: "helper-midList", mode: "subagent", hidden: false }]
      },
    })
    cleanups.push(() => listRelease.resolve(), () => bridgeRead.close(), () => bridgeReadStall.close(), () => bridgeList.close(), () => sibling.close())

    const fullPing = JSON.stringify({ jsonrpc: "2.0", id: 101, method: "ping" })
    const staged = openStagedBodyRequest({
      port: bridgeRead.port, path: `/mcp/${routeIdFromUrl(bridgeRead.url)}`, token: bridgeRead.token,
      firstChunk: fullPing.slice(0, 12), totalLength: Buffer.byteLength(fullPing),
    })
    cleanups.push(() => staged.abort())
    await staged.sentFirstChunk
    await Bun.sleep(25)
    await bridgeRead.close()
    staged.finishBody(fullPing.slice(12))
    const readRes = await withTimeout(staged.response, 1_000, "404 close after mid-readBody close")
    expect(readRes.status).toBe(404)
    expect(readRes.connection?.toLowerCase()).toContain("close")

    const stalled = openStagedBodyRequest({
      port: bridgeReadStall.port, path: `/mcp/${routeIdFromUrl(bridgeReadStall.url)}`, token: bridgeReadStall.token,
      firstChunk: fullPing.slice(0, 8), totalLength: Buffer.byteLength(fullPing),
    })
    cleanups.push(() => stalled.abort())
    await stalled.sentFirstChunk
    await Bun.sleep(25)
    await bridgeReadStall.close()
    const stallRes = await withTimeout(stalled.response, 1_000, "prompt 404 close on stalled readBody")
    expect(stallRes.status).toBe(404)
    expect(stallRes.connection?.toLowerCase()).toContain("close")

    const listReq = postMcp(bridgeList.url, bridgeList.token, { jsonrpc: "2.0", id: 102, method: "tools/list", params: {} })
    await listEntered.promise
    await bridgeList.close()
    const listRes = await withTimeout(listReq, 1_000, "prompt 404 close during listAgents")
    listRelease.resolve()
    expect(listRes.status).toBe(404)
    expect(isRecord(listRes.json) && listRes.json["error"] === "not_found").toBe(true)

    const sibJson = await postMcp(sibling.url, sibling.token, {
      jsonrpc: "2.0", id: 103, method: "tools/call",
      params: { name: "opencode_subagent", arguments: { agent: "helper-liveSib", prompt: "json-ok" } },
    })
    const sibSse = await postMcp(sibling.url, sibling.token, {
      jsonrpc: "2.0", id: 104, method: "tools/call",
      params: { name: "opencode_subagent", arguments: { agent: "helper-liveSib", prompt: "sse-ok" } },
    }, { accept: "text/event-stream" })
    expect(sibJson.status).toBe(200)
    expect(sibSse.status).toBe(200)
    expect(sibSse.contentType).toBe("text/event-stream; charset=utf-8")
  })

  test("9. pool drain and process exit initiate server.close before destroying connections and resolve drain after close callback without lock stalls", async () => {
    const drain = await setupDelayedIncompatibleDrainBag(cleanups, 25)
    const nextBridge = await withTimeout(startSimpleBridge("afterOrderedDrain"), 2_000, "ordered drain + rebind")
    drain.events.push("drain:resolved")
    cleanups.push(() => nextBridge.close())

    expect(drain.events.indexOf("server:close:start")).toBeGreaterThanOrEqual(0)
    expect(drain.events.indexOf("server:close:start")).toBeLessThan(drain.events.indexOf("socket:destroy"))
    expect(drain.events.indexOf("server:close:start")).toBeLessThan(drain.events.indexOf("closeAllConnections"))
    expect(drain.events.indexOf("server:close:cb")).toBeGreaterThan(drain.events.indexOf("server:close:start"))
    expect(drain.events.indexOf("server:close:cb")).toBeLessThan(drain.events.indexOf("drain:resolved"))
    expect((await postMcp(nextBridge.url, nextBridge.token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200)

    const exitProbe = await probeBagExitOrder(nextBridge.port, cleanups)
    expect(exitProbe.events.indexOf("exit:close")).toBeGreaterThanOrEqual(0)
    expect(exitProbe.events.indexOf("exit:close")).toBeLessThan(exitProbe.events.indexOf("exit:closeAll"))
    expect(exitProbe.listening).toBe(false)
  })

  test("10. installs lifetime post-bind error handling without hiding faults or crashing host, and closes leaked servers on invalid address bind", async () => {
    const exitBefore = process.listenerCount("exit")
    const slot = await startBlockingExecBridge("errLife", cleanups)
    const inFlight = postMcp(slot.bridge.url, slot.bridge.token, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "opencode_subagent", arguments: { agent: "helper-errLife", prompt: "wait" } },
    }).catch(() => undefined)
    await slot.entered

    const bag = getPoolBag()
    if (!isRecord(bag) || !(bag["server"] instanceof HttpServer)) throw new Error("expected active pool server")
    const liveServer = bag["server"]
    const logged: string[] = []
    const errSpy = spyOn(console, "error").mockImplementation((...args) => { logged.push(args.map(String).join(" ")) })
    cleanups.push(() => errSpy.mockRestore())

    expect(() => liveServer.emit("error", new Error("simulated-post-bind-fault"))).not.toThrow()
    await inFlight
    await Bun.sleep(30)
    expect(logged.some((line) => line.includes("simulated-post-bind-fault"))).toBe(true)
    expect(slot.getState().signal?.aborted).toBe(true)
    expect(getPoolBag()).toBeUndefined()
    expect(liveServer.listening).toBe(false)

    const recovered = await startSimpleBridge("afterFault")
    cleanups.push(() => recovered.close())
    expect(recovered.port).not.toBe(slot.bridge.port)
    expect((await postMcp(recovered.url, recovered.token, { jsonrpc: "2.0", id: 2, method: "ping" })).status).toBe(200)
    await slot.bridge.close()
    await recovered.close()

    const badBind = await runInvalidAddressBindProbe(cleanups)
    expect(badBind.error?.message).toMatch(/failed to bind a TCP port/)
    expect(badBind.server?.listening).toBe(false)
    expect(getPoolBag()).toBeUndefined()
    expect(process.listenerCount("exit")).toBe(exitBefore)
  })

  test("11. distinct pool.ts module instances share state bag, global lock gate across races, and trampoline refresh", async () => {
    const exitBefore = process.listenerCount("exit")
    const stamp = Date.now()
    const [poolA, poolB, poolC] = await Promise.all([
      importDistinctPoolModule(`t62a_pool_a_${stamp}`),
      importDistinctPoolModule(`t62a_pool_b_${stamp}`),
      importDistinctPoolModule(`t62a_pool_c_${stamp}`),
    ])
    expect(poolA.poolObject).not.toBe(poolB.poolObject)
    expect(poolB.poolObject).not.toBe(poolC.poolObject)

    const [tokA, tokB, tokC] = ["a".repeat(64), "b".repeat(64), "c".repeat(64)]
    const gateHold = deferred<void>()
    setPoolGate(gateHold.promise)
    const pA = poolA.registerRoute(makeEchoPoolRoute("A", tokA))
    const pB = poolB.registerRoute(makeEchoPoolRoute("B", tokB))
    await Bun.sleep(25)
    expect(getPoolBag()).toBeUndefined()
    gateHold.resolve()

    const [leaseA, leaseB] = await Promise.all([pA, pB])
    cleanups.push(() => leaseA.release(), () => leaseB.release())
    expect(leaseA.port).toBe(leaseB.port)
    expect(process.listenerCount("exit")).toBe(exitBefore + 1)

    const bag = getPoolBag()
    if (!isRecord(bag)) throw new Error("expected compatible shared pool bag")
    const counter = installTrampolineCounter(bag)
    expect((await postMcp(leaseA.url, tokA, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200)
    expect(counter.getHits()).toBe(1)

    const leaseC = await poolC.registerRoute(makeEchoPoolRoute("C", tokC))
    cleanups.push(() => leaseC.release())
    expect(leaseC.port).toBe(leaseA.port)
    expect((await postMcp(leaseA.url, tokA, { jsonrpc: "2.0", id: 2, method: "ping" })).status).toBe(200)
    expect((await postMcp(leaseC.url, tokC, { jsonrpc: "2.0", id: 3, method: "ping" })).status).toBe(200)
    expect((await postMcp(leaseC.url, tokA, { jsonrpc: "2.0", id: 4, method: "ping" })).status).toBe(401)
    expect(counter.getHits()).toBe(1)

    await Promise.all([leaseA.release(), leaseB.release(), leaseC.release()])

    // Rejected prior global gate + slow drain must still serialize distinct pool.ts instances onto one server.
    const slowDrain = await setupDelayedIncompatibleDrainBag(cleanups, 30)
    const rejectedGate = Promise.reject(new Error("stale-gate-rejection"))
    rejectedGate.catch(() => {})
    setPoolGate(rejectedGate)
    const [raceA, raceB] = await Promise.all([
      poolA.registerRoute(makeEchoPoolRoute("RA", tokA)),
      poolB.registerRoute(makeEchoPoolRoute("RB", tokB)),
    ])
    cleanups.push(() => raceA.release(), () => raceB.release())
    expect(raceA.port).toBe(raceB.port)
    expect(slowDrain.events.filter((e) => e === "server:close:start")).toHaveLength(1)
    expect((await postMcp(raceA.url, tokA, { jsonrpc: "2.0", id: 5, method: "ping" })).status).toBe(200)
    expect((await postMcp(raceB.url, tokB, { jsonrpc: "2.0", id: 6, method: "ping" })).status).toBe(200)

    await raceB.release()
    let active = raceA
    for (let i = 0; i < 6; i += 1) {
      const nextPool = i % 2 === 0 ? poolB : poolA
      const nextTok = i % 2 === 0 ? tokB : tokA
      const [, nextLease] = await Promise.all([active.release(), nextPool.registerRoute(makeEchoPoolRoute(`L${i}`, nextTok))])
      expect((await postMcp(nextLease.url, nextTok, { jsonrpc: "2.0", id: i, method: "ping" })).status).toBe(200)
      active = nextLease
    }
    await active.release()
    expect(getPoolBag()).toBeUndefined()
    expect(getPoolGate()).toBeUndefined()
    expect(process.listenerCount("exit")).toBe(exitBefore)
  })
})

describe("ACP-V2-62 T62-B: Cross-OS, newer-version, cellar-upgrade, and client-fs hardening", () => {
  test("Check 2: host-detect-fold classifies newer/prerelease hosts and CLIs as verdict='newer' while installer warns and proceeds without --force, refusing <2.1.4 and >=3.0.0 fail-closed", () => {
    expect(verdictOf({ detected: "2.7.0", declared: "2.6.6", testedBaseline: null })).toEqual({
      verdict: "newer",
      disagreement: ["detected-declared"],
    })
    expect(verdictOf({ detected: "2.6.7-rc.1", declared: "2.6.6", testedBaseline: null })).toEqual({
      verdict: "newer",
      disagreement: ["detected-declared"],
    })
    expect(verdictOf({ detected: "1.6.1", declared: "1.4.3", testedBaseline: "1.4.3" })).toEqual({
      verdict: "newer",
      disagreement: ["detected-declared", "detected-testedBaseline"],
    })
    expect(verdictOf({ detected: "1.9.0", declared: "2.6.6", testedBaseline: null })).toEqual({
      verdict: "mismatch",
      disagreement: ["detected-declared"],
    })
    expect(verdictOf({ detected: "3.0.0", declared: "2.6.6", testedBaseline: null })).toEqual({
      verdict: "mismatch",
      disagreement: ["detected-declared"],
    })

    for (const newer of ["opencode v2.7.0", "2.6.8-rc.1"]) {
      expect(classifyOpenCodeHostVersion(newer), newer).toMatchObject({ supported: true, verdict: "newer", status: "supported" })
    }
    for (const ok of ["opencode v2.6.7", "2.6.7-rc.1", "opencode v2.6.6", "2.6.6-rc.1", "2.4.6-rc.1"]) {
      expect(classifyOpenCodeHostVersion(ok), ok).toMatchObject({ supported: true, verdict: "consistent", status: "supported" })
    }
    for (const bad of ["1.9.0", "3.0.0", "2.1.4-beta.1"]) {
      expect(classifyOpenCodeHostVersion(bad), bad).toMatchObject({ supported: false, verdict: "mismatch", status: "unsupported" })
    }

    const box = makeInstallerSandbox("check2-newer", trackedDirs)
    box.writeExe(box.bin, "devin", '#!/bin/sh\necho "devin 3000.17.28"\n')
    const cfg = join(box.project, "opencode.json")

    for (const newerVer of ["opencode v2.7.0", "2.6.8-rc.1"]) {
      box.writeExe(box.bin, "opencode", `#!/bin/sh\necho "${newerVer}"\n`)
      if (existsSync(cfg)) unlinkSync(cfg)
      const installRes = box.runInstaller(["--project", box.project])
      expect(installRes.code, installRes.err).toBe(0)
      expect(installRes.err).toContain("verdict=newer")
      expect(readFileSync(cfg, "utf8")).toContain("hmoc-steward-acp")

      const checkRes = box.runInstaller(["--check", "--project", box.project])
      expect(checkRes.code, checkRes.err).toBe(0)
      expect(checkRes.out).toContain("verdict=newer")

      const diagRes = box.runInstaller(["--diagnostics", "--json", "--project", box.project])
      expect(diagRes.code, diagRes.err).toBe(0)
      const parsed: unknown = JSON.parse(diagRes.out)
      expect(isRecord(parsed) && isRecord(parsed["opencode"]) && parsed["opencode"]["verdict"] === "newer").toBe(true)
      expect(isRecord(parsed) && Array.isArray(parsed["trueConflicts"]) && parsed["trueConflicts"].length === 0).toBe(true)
    }

    for (const badVer of ["1.9.0", "3.0.0"]) {
      box.writeExe(box.bin, "opencode", `#!/bin/sh\necho "${badVer}"\n`)
      if (existsSync(cfg)) unlinkSync(cfg)
      expect(box.runInstaller(["--project", box.project]).code).toBe(1)
      expect(existsSync(cfg)).toBe(false)
    }

    const linuxBox = makeInstallerSandbox("check2-linux-diag", trackedDirs)
    linuxBox.writeExe(linuxBox.bin, "opencode", '#!/bin/sh\necho "opencode v2.6.6"\n')
    const linuxMiss = linuxBox.runInstaller(["--project", linuxBox.project], {}, { platformOverride: "linux" })
    expect(linuxMiss.code).toBe(2)
    for (const token of ["agy acp", "AGY_ACP_BIN", "harnesses.antigravity.bin", "copilot login", "COPILOT_ACP_BIN"]) {
      expect(linuxMiss.err).toContain(token)
    }
  }, INSTALLER_TIMEOUT_MS)

  test("Check 3a: evaluateGovernedArtifactUpgrade allows verified managed-cellar upgrades across 7 managers and fails closed on major/CalVer leaps, swaps, downgrades, and hash mismatches", () => {
    const shaA = "a".repeat(64)
    const shaB = "b".repeat(64)

    for (const c of MANAGED_CELLAR_UPGRADE_CASES) {
      expect(
        evaluateGovernedArtifactUpgrade({
          pinned: { path: c.wrapper, realpath: c.prev, sha256: shaA, version: c.v1 },
          resolvedPathRealpath: c.next,
          serving: { path: c.wrapper, realpath: c.next, sha256: shaB, version: c.v2 },
          platform: c.platform,
        }),
        c.label,
      ).toEqual({
        kind: "managed-cellar-upgrade",
        manager: c.manager,
        previousRealpath: c.prev,
        nextRealpath: c.next,
        previousSha256: shaA,
        previousVersion: c.v1,
      })
    }

    // Defensive fail-closed negatives: missing symlink proof, wrapper mismatch, cross-formula swap, /tmp swap, major/CalVer leap, downgrade, same-version hash mismatch.
    expect(evaluateGovernedArtifactUpgrade({ pinned: { realpath: "/opt/homebrew/Cellar/agy/1.5.24/bin/agy", sha256: shaA, version: "1.5.24" }, serving: { realpath: "/opt/homebrew/Cellar/agy/1.5.25/bin/agy", sha256: shaB, version: "1.5.25" }, platform: "darwin" }).kind).toBe("path-swap")
    expect(evaluateGovernedArtifactUpgrade({ pinned: { path: "/opt/homebrew/bin/agy", realpath: "/opt/homebrew/Cellar/agy/1.5.24/bin/agy", sha256: shaA, version: "1.5.24" }, resolvedPathRealpath: "/opt/homebrew/Cellar/agy/1.5.25/bin/agy", serving: { path: "/opt/homebrew/bin/other", realpath: "/opt/homebrew/Cellar/agy/1.5.25/bin/agy", sha256: shaB, version: "1.5.25" }, platform: "darwin" }).kind).toBe("path-swap")
    expect(evaluateGovernedArtifactUpgrade({ pinned: { realpath: "/opt/homebrew/Cellar/agy/1.5.24/bin/agy", sha256: shaA, version: "1.5.24" }, resolvedPathRealpath: "/opt/homebrew/Cellar/evil/1.5.25/bin/agy", serving: { realpath: "/opt/homebrew/Cellar/evil/1.5.25/bin/agy", sha256: shaB, version: "1.5.25" }, platform: "darwin" }).kind).toBe("path-swap")
    expect(evaluateGovernedArtifactUpgrade({ pinned: { realpath: "/opt/homebrew/Cellar/agy/1.5.24/bin/agy", sha256: shaA, version: "1.5.24" }, resolvedPathRealpath: "/tmp/swap/agy", serving: { realpath: "/tmp/swap/agy", sha256: shaB, version: "1.5.25" }, platform: "darwin" }).kind).toBe("path-swap")
    expect(evaluateGovernedArtifactUpgrade({ pinned: { realpath: "/opt/homebrew/Cellar/agy/1.5.24/bin/agy", sha256: shaA, version: "1.5.24" }, resolvedPathRealpath: "/opt/homebrew/Cellar/agy/2.0.0/bin/agy", serving: { realpath: "/opt/homebrew/Cellar/agy/2.0.0/bin/agy", sha256: shaB, version: "2.0.0" }, platform: "darwin" })).toEqual({ kind: "major-upgrade-requires-requalify", pinnedVersion: "1.5.24", servingVersion: "2.0.0" })
    expect(evaluateGovernedArtifactUpgrade({ pinned: { realpath: "/opt/bin/cursor", sha256: shaA, version: "2026.12.10" }, serving: { realpath: "/opt/bin/cursor", sha256: shaB, version: "2027.01.05" } })).toEqual({ kind: "major-upgrade-requires-requalify", pinnedVersion: "2026.12.10", servingVersion: "2027.01.05" })
    expect(evaluateGovernedArtifactUpgrade({ pinned: { realpath: "/opt/homebrew/Cellar/agy/1.5.25/bin/agy", sha256: shaA, version: "1.5.25" }, resolvedPathRealpath: "/opt/homebrew/Cellar/agy/1.5.24/bin/agy", serving: { realpath: "/opt/homebrew/Cellar/agy/1.5.24/bin/agy", sha256: shaB, version: "1.5.24" }, platform: "darwin" })).toEqual({ kind: "version-downgrade", pinnedVersion: "1.5.25", servingVersion: "1.5.24" })
    expect(evaluateGovernedArtifactUpgrade({ pinned: { realpath: "/opt/homebrew/Cellar/agy/1.5.24/bin/agy", sha256: shaA, version: "1.5.24" }, resolvedPathRealpath: "/opt/homebrew/Cellar/agy/1.5.25/bin/agy", serving: { realpath: "/opt/homebrew/Cellar/agy/1.5.25/bin/agy", sha256: shaB, version: "1.5.24" }, platform: "darwin" })).toEqual({ kind: "same-version-hash-mismatch", version: "1.5.24" })
  })

  test("Check 3b: real continuation and session/fork paths admit managed-cellar upgrades with upgradedFrom provenance and fail closed on major leaps, /tmp swaps, downgrades, and capability loss", async () => {
    const dir = realPathOf(mkdtempSync(join(tmpdir(), "t62b-cellar-live-")))
    trackedDirs.push(dir)
    const cellarBase = join(dir, ".linuxbrew", "Cellar", "agy")
    const v1Target = join(cellarBase, "1.5.24", "bin", "agy")
    const v2Target = join(cellarBase, "1.5.25", "bin", "agy")
    const majorTarget = join(cellarBase, "2.0.0", "bin", "agy")
    const downTarget = join(cellarBase, "1.5.22", "bin", "agy")
    const swapTarget = join(dir, "tmp-swap", "agy")
    const linkBin = join(dir, "bin", "agy")
    mkdirSync(dirname(linkBin), { recursive: true })

    const log1 = join(dir, "w1.ndjson")
    const log2 = join(dir, "w2.ndjson")
    const logFork = join(dir, "wfork.ndjson")
    const logMajor = join(dir, "wmajor.ndjson")
    const logDown = join(dir, "wdown.ndjson")

    writeForkCapableAcpBin(v1Target, { agentVersion: "1.5.24", wireLog: log1 })
    writeForkCapableAcpBin(v2Target, { agentVersion: "1.5.25", wireLog: log2 })
    writeForkCapableAcpBin(majorTarget, { agentVersion: "2.0.0", wireLog: logMajor })
    writeForkCapableAcpBin(downTarget, { agentVersion: "1.5.22", wireLog: logDown })
    mkdirSync(dirname(swapTarget), { recursive: true })
    // Copy exact v1 bytes to swapTarget so same-sha256 /tmp swap is tested on fork too.
    writeFileSync(swapTarget, readFileSync(v1Target), { mode: 0o755 })
    chmodSync(swapTarget, 0o755)
    symlinkSync(v1Target, linkBin)

    const hashV1 = readArtifactIdentity(linkBin).sha256
    const hashV2 = readArtifactIdentity(v2Target).sha256
    const store = makeMemoryStore()
    const parentID = "ses_parent_cellar"
    const sid = "ses_child_cellar"
    const provider = antigravityProfile.provider

    const d1 = makeTestDriver({ profile: antigravityProfile, cwd: dir, storage: store, bin: linkBin, parentID }, cleanups)
    const r1 = await collectStreamParts((await d1.doStream(makeCellarTurnCalls(provider, sid, parentID, "").turn1)).stream)
    expect(r1.errorText).toBe("")
    await d1.close()

    const savedV1Binding = structuredClone(store.map.get(`${BINDING_PREFIX}${sid}`))
    const savedV1Read = readSessionBindingDocument(savedV1Binding)
    const srcForeignID = savedV1Read.kind === "ok" && savedV1Read.binding.kind === "owned-trajectory" ? savedV1Read.binding.foreignSessionID : ""
    expect(srcForeignID).not.toBe("")
    const calls = makeCellarTurnCalls(provider, sid, parentID, r1.text)

    // 1. Advance symlink inside same cellar: 1.5.24 -> 1.5.25 -> continuation AND fork BOTH succeed.
    unlinkSync(linkBin)
    symlinkSync(v2Target, linkBin)
    const d2 = makeTestDriver({ profile: antigravityProfile, cwd: dir, storage: store, bin: linkBin, parentID }, cleanups)
    const r2 = await collectStreamParts((await d2.doStream(calls.cont)).stream)
    expect(r2.errorText).toBe("")
    expect(readWireMethods(log2)).toContain("session/load")
    expect(readWireMethods(log2)).toContain("session/prompt")

    const afterUpgrade = readSessionBindingDocument(store.map.get(`${BINDING_PREFIX}${sid}`))
    expect(afterUpgrade.kind).toBe("ok")
    if (afterUpgrade.kind === "ok" && afterUpgrade.binding.kind === "owned-trajectory") {
      expect(afterUpgrade.binding.harnessPolicy?.acpBinary.realpath).toBe(realPathOf(v2Target))
      expect(afterUpgrade.binding.harnessPolicy?.acpBinary.sha256).toBe(hashV2)
      expect(afterUpgrade.binding.harnessPolicy?.upgradedFrom?.sha256).toBe(hashV1)
    }
    await d2.close()

    const forkStore = makeMemoryStore()
    forkStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedV1Binding))
    writeForkCapableAcpBin(v2Target, { agentVersion: "1.5.25", wireLog: logFork, salt: "fork-v2" })
    const dFork = makeTestDriver({ profile: antigravityProfile, cwd: dir, storage: forkStore, bin: linkBin, parentID }, cleanups)
    const rFork = await collectStreamParts((await dFork.doStream(calls.fork("ses_fork_ok"))).stream)
    expect(rFork.errorText).toBe("")
    expect(readWireMethods(logFork)).toContain("session/fork")
    expect(readWireMethods(logFork)).not.toContain("session/new")
    const forkedBinding = readSessionBindingDocument(forkStore.map.get(`${BINDING_PREFIX}ses_fork_ok`))
    expect(forkedBinding.kind).toBe("ok")
    if (forkedBinding.kind === "ok" && forkedBinding.binding.kind === "owned-trajectory") {
      expect(forkedBinding.binding.harnessPolicy?.acpBinary.realpath).toBe(realPathOf(v2Target))
      expect(forkedBinding.binding.harnessPolicy?.upgradedFrom?.sha256).toBe(hashV1)
    }
    await dFork.close()

    // 2. Major bump (2.0.0), downgrade (1.5.22), and /tmp swap (same-sha256 copy) fail closed on continuation AND refuse session/fork.
    for (const bad of [
      { label: "major", target: majorTarget, log: logMajor, needle: "major-version bump" },
      { label: "downgrade", target: downTarget, log: logDown, needle: "downgrade" },
      { label: "tmp-swap", target: swapTarget, log: log1, needle: "path swap" },
    ]) {
      unlinkSync(linkBin)
      symlinkSync(bad.target, linkBin)
      const beforeContLen = readWireMethods(bad.log).length
      const contStore = makeMemoryStore()
      contStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedV1Binding))
      const dBadCont = makeTestDriver({ profile: antigravityProfile, cwd: dir, storage: contStore, bin: linkBin, parentID }, cleanups)
      const resBadCont = await collectStreamParts((await dBadCont.doStream(calls.cont)).stream)
      expect(resBadCont.errorText, `${bad.label} cont`).toContain(bad.needle)
      expect(readWireMethods(bad.log).slice(beforeContLen), `${bad.label} cont zero initialize`).toEqual([])
      await dBadCont.close()

      const badForkLog = bad.label === "tmp-swap" ? log1 : join(dir, `wfork-${bad.label}.ndjson`)
      if (bad.label !== "tmp-swap") {
        writeForkCapableAcpBin(bad.target, { agentVersion: bad.label === "major" ? "2.0.0" : "1.5.22", wireLog: badForkLog, salt: `f-${bad.label}` })
      }
      const beforeForkLen = readWireMessages(badForkLog).length
      const badForkStore = makeMemoryStore()
      badForkStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedV1Binding))
      const dBadFork = makeTestDriver({ profile: antigravityProfile, cwd: dir, storage: badForkStore, bin: linkBin, parentID }, cleanups)
      const forkResult = await collectStreamParts((await dBadFork.doStream(calls.fork(`ses_fork_${bad.label}`))).stream)
      expect(forkResult.errorText, `${bad.label} fork fallback live`).toBe("")
      const observedMsgs = readWireMessages(badForkLog).slice(beforeForkLen)
      const observedMethods = observedMsgs.flatMap((m) => (typeof m["method"] === "string" ? [m["method"]] : []))
      expect(observedMethods, `${bad.label} fallback session/new`).toContain("session/new")
      expect(observedMethods, `${bad.label} no session/fork`).not.toContain("session/fork")
      expect(JSON.stringify(observedMsgs), `${bad.label} no ineligible source ID`).not.toContain(srcForeignID)
      await dBadFork.close()
    }

    // 3. Actual upgraded peer capability loss (upgraded peer drops loadSession) fails closed with no false journal or upgraded pin.
    const capLossTarget = join(cellarBase, "1.5.26", "bin", "agy")
    const capLossLog = join(dir, "wcaploss.ndjson")
    writeForkCapableAcpBin(capLossTarget, { agentVersion: "1.5.26", wireLog: capLossLog, loadSession: false })
    unlinkSync(linkBin)
    symlinkSync(capLossTarget, linkBin)
    const capStore = makeMemoryStore()
    const capJournal: Record<string, unknown>[] = []
    capStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedV1Binding))
    const dCap = makeTestDriver(
      { profile: antigravityProfile, cwd: dir, storage: capStore, bin: linkBin, parentID, bridgeJournal: (e) => capJournal.push(e) },
      cleanups,
    )
    const capRes = await collectStreamParts((await dCap.doStream(calls.cont)).stream)
    expect(capRes.errorText).toContain("loadSession")
    expect(capJournal.some((e) => e["event"] === "harness-policy-upgraded")).toBe(false)
    const afterCapLoss = readSessionBindingDocument(capStore.map.get(`${BINDING_PREFIX}${sid}`))
    expect(afterCapLoss.kind).toBe("ok")
    if (afterCapLoss.kind === "ok" && afterCapLoss.binding.kind === "owned-trajectory") {
      expect(afterCapLoss.binding.harnessPolicy?.acpBinary.sha256).toBe(hashV1)
      expect(afterCapLoss.binding.harnessPolicy?.upgradedFrom).toBeUndefined()
    }
    await dCap.close()
  })

  test("Check 4: production claude-acp withdraws client-fs while 6-OS symlink/junction matrix requires exact trusted QualificationReceipt and fails closed on spoofs", () => {
    const dir = realPathOf(mkdtempSync(join(tmpdir(), "t62b-client-fs-")))
    trackedDirs.push(dir)
    const handlers = {
      onReadTextFile: async () => ({ content: "ok" }),
      onWriteTextFile: async () => ({}),
    }
    const pkgRoot = join(dir, "opt", "homebrew", "Cellar", "claude-agent-acp", "0.118.2-beta.1", "libexec", "lib", "node_modules", "@agentclientprotocol", "claude-agent-acp")
    const realBin = join(pkgRoot, "dist", "index.js")
    mkdirSync(dirname(realBin), { recursive: true })
    writeFileSync(realBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    chmodSync(realBin, 0o755)
    writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({ name: "@agentclientprotocol/claude-agent-acp", version: "0.118.2-beta.1", bin: { "claude-agent-acp": "./dist/index.js" } }))
    const brewLink = join(dir, "opt", "homebrew", "bin", "claude-agent-acp")
    mkdirSync(dirname(brewLink), { recursive: true })
    symlinkSync(realBin, brewLink)

    expect(qualificationVerifierFor(claudeAcpProfile.id)?.receiptCount).toBe(0)
    expect(
      prepareProfileEngine(claudeAcpProfile, brewLink)({
        cwd: dir,
        events: handlers,
        hostPermissionAssertAvailable: true,
        qualificationVerifier: qualificationVerifierFor(claudeAcpProfile.id),
      }).clientCapabilities.fs,
    ).toEqual({ readTextFile: false, writeTextFile: false })

    const synthProfile = {
      ...claudeAcpProfile,
      id: "synthetic-fs",
      provider: "synthetic-fs",
      launch: { ...claudeAcpProfile.launch, defaultCommand: "claude-agent-acp", acpVersion: "0.118.1", acpPackage: "@agentclientprotocol/claude-agent-acp", argv: (bin: string) => [bin] },
    }
    const realResolved = realPathOf(realBin)
    const linkIdentity = readArtifactIdentity(brewLink)
    const trusted = buildSyntheticTrustedQualification({
      harnessId: synthProfile.id,
      dialectId: synthProfile.dialect.id,
      version: "0.118.2-beta.1",
      executableSha256: linkIdentity.sha256,
      resolvedBin: realResolved,
      argv: [realResolved],
      cwd: dir,
      effectiveMode: "default",
      rules: [],
      actions: [["read", "deny"], ["edit", "deny"]],
    })
    expect(
      prepareProfileEngine(synthProfile, brewLink)({
        cwd: dir,
        events: handlers,
        hostPermissionAssertAvailable: true,
        qualificationVerifier: trusted.verifier,
        qualificationRoute: trusted.routeContext,
      }).clientCapabilities.fs,
    ).toEqual({ readTextFile: true, writeTextFile: true })

    // Drifting symlink target invalidates executableSha256 + launchDigest
    const driftedBin = join(dir, "other.js")
    writeFileSync(driftedBin, "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    unlinkSync(brewLink)
    symlinkSync(driftedBin, brewLink)
    expect(
      prepareProfileEngine(synthProfile, brewLink)({
        cwd: dir,
        events: handlers,
        hostPermissionAssertAvailable: true,
        qualificationVerifier: trusted.verifier,
        qualificationRoute: trusted.routeContext,
      }).clientCapabilities.fs,
    ).toEqual({ readTextFile: false, writeTextFile: false })

    for (const row of SIX_OS_SYMLINK_CLIENT_FS_MATRIX) {
      const io = makeVirtualFsIo({
        files: {
          [row.real]: row.body,
          [row.pkgJson]: JSON.stringify({ name: row.pkg, version: row.version, bin: { cli: row.binRel } }),
          ...(row.platform === "win32" ? { "C:\\Windows\\System32\\cmd.exe": "MZ\u0090\u0000" } : {}),
        },
        ...(row.symlinks === undefined ? {} : { symlinks: row.symlinks }),
        ...(row.junctions === undefined ? {} : { junctions: row.junctions }),
        caseInsensitive: row.platform === "win32",
      })
      const rowEnv = {
        ...(row.env ?? {}),
        ...(row.platform === "win32" ? { ComSpec: "C:\\Windows\\System32\\cmd.exe" } : {}),
        PATH: dirname(row.link),
      }
      const target = { platform: row.platform, arch: row.arch, io, env: rowEnv }
      const rowId = readArtifactIdentity(row.link, [], io)
      const rowProfile = {
        ...claudeAcpProfile,
        id: row.profile.id === "claude-acp" ? "synthetic-fs" : row.profile.id,
        provider: row.profile.id === "claude-acp" ? "synthetic-fs" : row.profile.id,
        launch: {
          ...claudeAcpProfile.launch,
          defaultCommand: row.profile.launch.defaultCommand ?? "cli",
          acpVersion: row.profile.launch.acpVersion,
          acpPackage: row.profile.launch.acpPackage,
          argv: (bin: string) => [bin],
        },
      }
      const rowTrusted = buildSyntheticTrustedQualification({
        harnessId: rowProfile.id,
        dialectId: rowProfile.dialect.id,
        version: row.version,
        executableSha256: rowId.sha256,
        resolvedBin: row.real,
        argv: [row.real],
        cwd: row.platform === "win32" ? "C:\\repo" : "/repo",
        platform: row.platform,
        arch: row.arch,
        effectiveMode: "default",
        rules: [],
        actions: [["read", "deny"], ["edit", "deny"]],
      })
      const prep = prepareProfileEngine(rowProfile, row.link, rowEnv)({
        cwd: row.platform === "win32" ? "C:\\repo" : "/repo",
        events: handlers,
        hostPermissionAssertAvailable: true,
        qualificationVerifier: rowTrusted.verifier,
        qualificationRoute: rowTrusted.routeContext,
        osTarget: target,
      })
      expect(prep.clientCapabilities.fs, row.label).toEqual({ readTextFile: true, writeTextFile: true })
      expect(prep.acpBinaryProvenance.path, row.label).toBe(row.real)
    }

    const emptyLinuxIo = makeVirtualFsIo({ files: {} })
    const prepLinuxAgy = prepareProfileEngine(antigravityProfile, undefined, { PATH: "/usr/bin", HOME: "/home/u" })
    expect(() =>
      prepLinuxAgy({ cwd: "/home/u/repo", events: {}, osTarget: { platform: "linux", arch: "x64", homedir: "/home/u", io: emptyLinuxIo } }),
    ).toThrow(/agy acp.*AGY_ACP_BIN.*harnesses\.antigravity\.bin/)
  })
})

describe("ACP-V2-62 T62-C: Bilingual google-ai-plan vs Antigravity ACP docs and workflow support anchors", () => {
  test("Check 5: every workflow, canonical absolute, and same-page support fragment resolves and bilingual EN/VI docs + skill stay factual", () => {
    const numberedSlugs = extractGitHubHeadingSlugs("## 1. Quick troubleshooting\n## 2. Diagnostics and doctor\n")
    expect(numberedSlugs.has("quick-troubleshooting")).toBe(false)
    expect(numberedSlugs.has("1-quick-troubleshooting")).toBe(true)

    const repoRoot = fileURLToPath(new URL("..", import.meta.url))
    const audit = auditT62DocsAndAnchors(repoRoot)
    expect(audit.workflowFragments.length).toBeGreaterThanOrEqual(MANDATORY_WORKFLOW_SUPPORT_FRAGMENTS.length)
    for (const required of MANDATORY_WORKFLOW_SUPPORT_FRAGMENTS) {
      expect(audit.supportSlugs.has(required), `docs/support.md missing #${required}`).toBe(true)
    }
    expect(audit.violations).toEqual([])
  })

  test("Check 5b: negative controls reject malformed suffixed/empty fragments, broken same-page EN/VI links, and relative skill links", () => {
    const extracted = extractWorkflowSupportFragmentsFromText(
      "fixture.yml",
      `a: "support.md#quick-troubleshooting/extra"\nb: "support.md#"\nc: "support.md/extra#diagnostics-and-doctor"\n`,
    )
    expect(extracted).toEqual([
      { workflowFile: "fixture.yml", pathSuffix: "", fragment: "quick-troubleshooting/extra" },
      { workflowFile: "fixture.yml", pathSuffix: "", fragment: "" },
      { workflowFile: "fixture.yml", pathSuffix: "/extra", fragment: "diagnostics-and-doctor" },
    ])

    const repoRoot = fileURLToPath(new URL("..", import.meta.url))
    for (const item of T62_DOCS_NEGATIVE_MUTATIONS) {
      const res = auditMutatedDocsTree(repoRoot, item.mutations)
      for (const needle of item.expectedSubstrings) {
        expect(res.violations.some((v) => v.includes(needle)), `${item.label}: missing ${needle}`).toBe(true)
      }
    }
  })
})
