import { describe, expect, test } from "bun:test"
import { createHash, randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join, sep } from "node:path"
import type { SubprocessHandle } from "../src/cross-os-platform"
import { testToken } from "./support/test-tokens"
import {
  ALLOWED_UAT_BASE_ENV_KEYS, UAT_EVIDENCE_ENV, apiJson, apiRequest, buildIsolatedUatEnv, callStewardRpc,
  createIsolatedUatLayout, createSession, dataRows, locationQuery, peerEvent, promptCount, provisionAllPeers,
  readSessionInboxSynthetics, readSessionMessages, rec, recordUatEvidence, redactUatErrorText,
  replyAllPendingPermissions, resolveUatScratchRoot, sendAndWait, startUatOpenCodeServer, str,
  verifyUatCandidateSnapshot, waitForFile, waitForPermissionRequests, waitForProviderModel,
  waitForSessionIdle, withIsolatedHost, writeUatConfig, type UatHostServer,
} from "./support/uat-installed-host"
import {
  LIVE_AGY_GATE_ENV, LIVE_ALLOWED_OUTBOUND_METHODS, assertDirectAgyCliLaunch, assertLiveAllowedMethod,
  executeZeroPromptHandshakeProtocol, liveAntigravityGateEnabled, liveRequest, pumpLiveStdout,
  resolveOwnedTarget, runLiveAntigravityZeroPromptHandshake, sendLiveOutbound, sessionClosesAdvertised,
  verifyOwnedProcessGroup, waitForLiveResponse, type LiveOutboundState, type LivePendingMap, type LiveRequestChannel,
} from "./support/uat-live-antigravity"
import { UAT_PROVIDER_ROWS, readUatPeerLog } from "./support/uat-scripted-peer"

const UAT_CANDIDATE = process.env["HMOC_UAT_CANDIDATE"]?.trim() ?? ""
const UAT_OPTED_IN = UAT_CANDIDATE.length > 0
const LIVE_AGY_OPTED_IN = liveAntigravityGateEnabled(process.env)
const STEWARD_PROVIDER_IDS = ["devin", "antigravity", "claude-acp", "cursor", "github-copilot-acp"] as const
const STEWARD_PROVIDER_ID_SET: ReadonlySet<string> = new Set(STEWARD_PROVIDER_IDS)
const STRICT_EFFORT_REFUSAL_RE = /(?:effort|variant|thinking_level|strict-facet|advertised).*(?:low|unadvertised|unsupported|not advertised|refus|invalid)|(?:unadvertised|unsupported|invalid).*(?:effort|variant|thinking_level|facet)|\blow\b.*(?:effort|variant|advertised|supported)/i

const sha256File = (filePath: string): string => createHash("sha256").update(readFileSync(filePath)).digest("hex")
const nonce = (label: string): string => `${label}-${randomBytes(4).toString("hex")}`
const errorMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const textStream = (chunks: readonly string[]): ReadableStream<Uint8Array> => {
  const enc = new TextEncoder()
  return new ReadableStream<Uint8Array>({ start(c) { for (const s of chunks) c.enqueue(enc.encode(s)); c.close() } })
}
const compareSemverGte = (version: string, min: readonly [number, number, number]): boolean => {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (m === null) return false
  const parts: readonly [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3])]
  for (let i = 0; i < 3; i += 1) if (parts[i]! !== min[i]!) return parts[i]! > min[i]!
  return true
}

describe("UAT installed-host harness — unit guards", () => {
  test("buildIsolatedUatEnv redirects paths inside isolated root and strips ambient secrets", () => {
    const layout = createIsolatedUatLayout("hmoc-uat-unit-env-")
    try {
      const strippedKeys = ["OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCODE_PASSWORD", "HMOC_UAT_CANDIDATE", "HMOC_LIVE_ANTIGRAVITY_HANDSHAKE", "DEVIN_API_KEY", "GEMINI_API_KEY", "ANTHROPIC_API_KEY", "CURSOR_API_KEY", "GITHUB_TOKEN", "NPM_TOKEN", "NODE_AUTH_TOKEN"] as const
      const ambient: Record<string, string> = {
        PATH: "/usr/local/bin:/usr/bin:/bin", TMPDIR: "/var/tmp/uat-allowed", LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8", TERM: "xterm-256color", HOME: "/ambient/home", USERPROFILE: "/ambient/home",
        XDG_CONFIG_HOME: "/ambient/.config", XDG_DATA_HOME: "/ambient/.local/share", XDG_CACHE_HOME: "/ambient/.cache",
        XDG_STATE_HOME: "/ambient/.local/state", OPENCODE_CONFIG_DIR: "/ambient/.config/opencode", ND_BRIDGE_LOG: "/ambient/bridge.jsonl",
      }
      for (const key of strippedKeys) ambient[key] = testToken("uat_", key.toLowerCase(), "_secret")
      const isolated = buildIsolatedUatEnv(layout, ambient)
      for (const key of ALLOWED_UAT_BASE_ENV_KEYS) expect(isolated[key]).toBe(ambient[key])
      const rootPrefix = `${layout.isolatedRoot}${sep}`
      for (const key of ["HOME", "USERPROFILE", "OPENCODE_TEST_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "APPDATA", "LOCALAPPDATA", "OPENCODE_CONFIG_DIR", "ND_BRIDGE_LOG"] as const) {
        expect(isolated[key]?.startsWith(rootPrefix)).toBe(true)
        expect(isolated[key]).not.toBe(ambient[key])
      }
      expect(isolated["OPENCODE_DISABLE_PROJECT_CONFIG"]).toBe("1")
      expect(isolated["OPENCODE_CONFIG_PROJECT_DISABLE"]).toBe("1")
      for (const key of strippedKeys) expect(Object.hasOwn(isolated, key)).toBe(false)
    } finally { rmSync(layout.isolatedRoot, { recursive: true, force: true }) }
  })

  test("verifyUatCandidateSnapshot, resolveUatScratchRoot, dataRows, redactUatErrorText, and recordUatEvidence enforce strict validation", () => {
    const layout = createIsolatedUatLayout("hmoc-uat-unit-val-")
    try {
      const noPkg = join(layout.isolatedRoot, "no-pkg"), valid = join(layout.isolatedRoot, "valid-snap"), fileNotDir = join(layout.isolatedRoot, "not-a-dir.txt")
      mkdirSync(noPkg, { recursive: true }); mkdirSync(valid, { recursive: true })
      writeFileSync(join(valid, "package.json"), JSON.stringify({ name: "hmoc-steward-acp" }), "utf8")
      writeFileSync(fileNotDir, "file", "utf8")

      expect(() => verifyUatCandidateSnapshot("relative/path")).toThrow(/absolute snapshot path/)
      expect(() => verifyUatCandidateSnapshot(join(layout.isolatedRoot, "missing"))).toThrow(/does not exist/)
      expect(() => verifyUatCandidateSnapshot(noPkg)).toThrow(/missing package\.json/)
      expect(verifyUatCandidateSnapshot(valid)).toBe(realpathSync(valid))

      expect(() => resolveUatScratchRoot({ HMOC_UAT_SCRATCH_ROOT: "relative/scratch" })).toThrow(/absolute path/)
      expect(() => resolveUatScratchRoot({ HMOC_UAT_SCRATCH_ROOT: `${layout.isolatedRoot}\n/evil` })).toThrow(/control characters/)
      expect(() => resolveUatScratchRoot({ HMOC_UAT_SCRATCH_ROOT: fileNotDir })).toThrow(/not a directory/)
      expect(resolveUatScratchRoot({ HMOC_UAT_SCRATCH_ROOT: layout.workspaceDir })).toBe(layout.workspaceDir)

      expect(() => dataRows(undefined)).toThrow(/Malformed OpenCode response envelope/)
      expect(() => dataRows({ data: "not-array" })).toThrow(/Malformed OpenCode response envelope/)
      expect(() => dataRows({ data: [42] })).toThrow(/non-object item/)
      expect(dataRows({ data: [{ id: "ok" }] })).toEqual([{ id: "ok" }])

      const redacted = redactUatErrorText(`${testToken("Bearer", " ", "abc123SECRET")} /Users/example-op/secret`)
      expect(redacted).not.toContain("abc123SECRET")
      expect(redacted).not.toContain("example-op")

      const evPath = join(layout.isolatedRoot, "ev.json")
      expect(() => recordUatEvidence({ candidate: null }, { [UAT_EVIDENCE_ENV]: "relative.json" })).toThrow(/absolute path/)
      expect(() => recordUatEvidence({ candidate: null }, { [UAT_EVIDENCE_ENV]: `${evPath}\0` })).toThrow(/control characters/)
      recordUatEvidence({ candidate: valid, journeys: { "VJ-1": { passed: true, assertions: ["a"] } } }, { [UAT_EVIDENCE_ENV]: evPath })
      const merged = recordUatEvidence({ journeys: { "VJ-1": { passed: true, assertions: ["b"] } } }, { [UAT_EVIDENCE_ENV]: evPath })
      expect(merged).toEqual({ schemaVersion: 1, candidate: valid, journeys: { "VJ-1": { passed: true, assertions: ["a", "b"] } } })
    } finally { rmSync(layout.isolatedRoot, { recursive: true, force: true }) }
  })

  test("live Antigravity guards: gate, allowlist, direct-cli classifier, JSON-RPC redaction, write-failure, close semantics, and PGID retention", async () => {
    expect(liveAntigravityGateEnabled({})).toBe(false)
    expect(liveAntigravityGateEnabled({ [LIVE_AGY_GATE_ENV]: "0" })).toBe(false)
    expect(liveAntigravityGateEnabled({ [LIVE_AGY_GATE_ENV]: "true" })).toBe(false)
    expect(liveAntigravityGateEnabled({ [LIVE_AGY_GATE_ENV]: "1" })).toBe(true)
    expect([...LIVE_ALLOWED_OUTBOUND_METHODS].sort()).toEqual(["initialize", "session/close", "session/new"])
    expect(() => assertLiveAllowedMethod("session/prompt")).toThrow(/refused before write/)
    expect(() => assertLiveAllowedMethod("session/load")).toThrow(/refused before write/)
    expect(() => assertDirectAgyCliLaunch({ executable: "/opt/agy_acp_server.par", argv: ["/opt/agy_acp_server.par"], source: "managed" }, "darwin")).toThrow(/managed server fallback refused/)
    expect(() => assertDirectAgyCliLaunch({ executable: "/opt/agy", argv: ["/opt/agy"], source: "path" }, "darwin")).toThrow(/direct agy acp CLI launch required/)
    expect(assertDirectAgyCliLaunch({ executable: "/usr/local/bin/agy", argv: ["/usr/local/bin/agy", "acp"], source: "path" }, "darwin").launchKind).toBe("direct-cli")

    let bytesWritten = 0
    const state: LiveOutboundState = { methodsSent: [], promptFramesSent: 0 }
    const transport = { write: (line: string) => { bytesWritten += Buffer.byteLength(line) } }
    await expect(sendLiveOutbound("session/prompt", { sessionId: "s1", prompt: [] }, 1, transport, state)).rejects.toThrow(/refused before write/)
    await expect(sendLiveOutbound("session/load", { sessionId: "s1" }, 2, transport, state)).rejects.toThrow(/refused before write/)
    expect(bytesWritten).toBe(0)
    await sendLiveOutbound("initialize", { protocolVersion: 1 }, 3, transport, state)
    expect(bytesWritten).toBeGreaterThan(0)
    expect(state).toEqual({ methodsSent: ["initialize"], promptFramesSent: 0 })

    const rawTok = testToken("Bearer", " ", "s".repeat(28))
    const p1: LivePendingMap = new Map()
    const e1 = waitForLiveResponse(p1, 1, "antigravity").then(() => "", errorMsg)
    await pumpLiveStdout(textStream([`{bad-json ${rawTok}\n`]), p1, "antigravity")
    expect(await e1).toBe("antigravity: live handshake received malformed JSON-RPC output")
    const p2: LivePendingMap = new Map()
    const e2 = waitForLiveResponse(p2, 2, "antigravity").then(() => "", errorMsg)
    await pumpLiveStdout(textStream([`{"jsonrpc":"2.0","id":2,"error":{"code":1.5,"message":"${rawTok}"}}\n`]), p2, "antigravity")
    expect(await e2).toBe("antigravity: live handshake received malformed JSON-RPC output")

    const unhandled: unknown[] = []
    const onUnhandled = (r: unknown): void => { unhandled.push(r) }
    process.on("unhandledRejection", onUnhandled)
    try {
      const pWrite: LivePendingMap = new Map()
      const other = waitForLiveResponse(pWrite, 99, "antigravity").then(() => "", errorMsg)
      let seq = 0
      const ch: LiveRequestChannel = { harness: "antigravity", state: { methodsSent: [], promptFramesSent: 0 }, pending: pWrite, nextId: () => ++seq, transport: { write: async () => { throw new Error(`disk fail ${rawTok}`) } } }
      expect(await liveRequest("initialize", { protocolVersion: 1 }, ch).then(() => "", errorMsg)).toBe("antigravity: live handshake write failed")
      expect(await other).toBe("antigravity: live handshake write failed")
      await Bun.sleep(20)
    } finally { process.off("unhandledRejection", onUnhandled) }
    expect(unhandled).toEqual([])

    expect(sessionClosesAdvertised({ agentCapabilities: { sessionCapabilities: { close: {} } } })).toBe(true)
    expect(sessionClosesAdvertised({ agentCapabilities: {} })).toBe(false)
    const runMockProtocol = (advertiseClose: boolean, failClose: boolean) => {
      const pending: LivePendingMap = new Map()
      let seq = 0
      const transport = {
        write: (line: string) => {
          const msg = rec(JSON.parse(line)), id = typeof msg?.["id"] === "number" ? msg["id"] : -1, m = str(msg, "method"), w = pending.get(id)
          if (w === undefined) return
          pending.delete(id)
          if (m === "initialize") w.resolve({ protocolVersion: 1, agentCapabilities: { loadSession: true, ...(advertiseClose ? { sessionCapabilities: { close: {} } } : {}) } })
          else if (m === "session/new") w.resolve({ sessionId: "s_mock_1", configOptions: [{ id: "model", category: "model", options: [{ value: "gemini-4-neon" }] }] })
          else if (m === "session/close") { if (failClose) w.reject(new Error("antigravity: JSON-RPC error (-32603)")); else w.resolve({}) }
        },
      }
      return executeZeroPromptHandshakeProtocol({ harness: "antigravity", state: { methodsSent: [], promptFramesSent: 0 }, pending, nextId: () => ++seq, transport }, "/tmp/sterile")
    }
    const unadv = await runMockProtocol(false, true)
    expect(unadv.advertisedClose).toBe(false)
    expect(unadv.sessionClosed).toBe(false)
    expect(unadv.methodsSent).toEqual(["initialize", "session/new"])
    await expect(runMockProtocol(true, true)).rejects.toThrow(/JSON-RPC error \(-32603\)/)

    const exitedLeader: SubprocessHandle = { pid: 4242, exited: Promise.resolve(0), kill: () => {} }
    expect(await verifyOwnedProcessGroup(exitedLeader, resolveOwnedTarget(true, 4242, 4242, 9999, "darwin"), { listGroupMembers: async () => [], selfPid: 9999 })).toEqual({ kind: "group", processGroupId: 4242 })
  })
})

describe("UAT installed-host HOST-Z (VJ-1..VJ-9)", () => {
  test.skipIf(!UAT_OPTED_IN)("VJ-1, VJ-2, VJ-3, VJ-5, VJ-6, VJ-7, VJ-8, VJ-9 core journeys on real installed OpenCode 2.6.7", async () => {
    const candidateRoot = verifyUatCandidateSnapshot(UAT_CANDIDATE)
    let slowReadyPath = ""
    await withIsolatedHost(
      "hmoc-uat-core-",
      (layout, logPath) => {
        slowReadyPath = join(layout.isolatedRoot, "slow-ready.marker")
        const resourceFixturePath = join(layout.isolatedRoot, "resource-fixture.json")
        const syntheticHome = "/Users/uat-operator-home/private/secret.txt"
        writeFileSync(resourceFixturePath, JSON.stringify({
          uri: `file://${syntheticHome}?token=${testToken("qry", "Secret", "999999")}`,
          text: `${testToken("Bearer", " ", "uatTok", "X".repeat(28))} ${syntheticHome} ${"Z".repeat(19_000)}`,
        }), "utf8")
        return [{ package: candidateRoot, options: { harnesses: provisionAllPeers(layout.isolatedRoot, logPath, { bridgeOverrides: { antigravity: "same-provider", devin: false }, slowReadyPath, resourceFixturePath }) } }]
      },
      async ({ layout, server, logPath }) => {
          const query = locationQuery(layout.workspaceDir)

          // VJ-1: cold startup surface, zero startup prompts, zero freebuff, zero legacy suffix.
          expect(compareSemverGte(str(rec((await apiJson(server, "GET", "/api/info")).data), "version") ?? "", [2, 6, 7])).toBe(true)
          for (const row of UAT_PROVIDER_ROWS) await waitForProviderModel(server, layout.workspaceDir, row.providerID, row.modelId)
          const [provResp, modelResp, skillResp, cmdResp, guiResp] = await Promise.all([
            apiJson(server, "GET", `/api/provider?${query}`), apiJson(server, "GET", `/api/model?${query}`),
            apiJson(server, "GET", `/api/skill?${query}`), apiJson(server, "GET", `/api/command?${query}`),
            apiJson(server, "GET", `/api/plugin/gui?id=hmoc-steward-acp&include=files&${query}`),
          ])
          const provList = dataRows(provResp.data), modelList = dataRows(modelResp.data)
          expect(provList.some((p) => (str(p, "id") ?? "").toLowerCase().includes("freebuff"))).toBe(false)
          for (const p of provList) expect(str(p, "name") ?? "").not.toContain(" (native delegation)")
          for (const m of modelList) expect(str(m, "name") ?? "").not.toContain(" (native delegation)")
          expect(dataRows(skillResp.data).some((s) => str(s, "id") === "hmoc-steward-acp-onboarding" || str(s, "name") === "hmoc-steward-acp-onboarding")).toBe(true)
          expect(dataRows(cmdResp.data).some((c) => str(c, "name") === "acp-doctor")).toBe(true)
          const guiData = rec(rec(guiResp.data)?.["data"]), guiManifestPath = str(guiData, "manifest") ?? ""
          expect(guiManifestPath.endsWith("gui/plugin.toml")).toBe(true)
          const guiFiles = Array.isArray(guiData?.["files"]) ? guiData["files"] : []
          const guiManifestText = str(guiFiles.map((f) => rec(f)).find((f) => str(f, "path") === "plugin.toml"), "content") ?? readFileSync(guiManifestPath, "utf8")
          expect(guiManifestText).toContain('id = "hmoc-steward-acp"')
          expect(guiManifestText).toContain('contract = "1.22"')
          expect(promptCount(logPath)).toBe(0)
          recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-1": { passed: true, assertions: ["api/info>=2.6.7", "5-providers-active", "no-freebuff", "no-legacy-suffix", "onboarding-skill", "acp-doctor-command", "gui-contract-1.22", "zero-startup-prompts"] } } })

          // VJ-2: rich root turn, strict-facet refusal on unadvertised effort, effort-less orchestrator.
          const richNonce = nonce("vj2-rich")
          const vj2Sid = await createSession(server, layout.workspaceDir, { providerID: "antigravity", id: "gemini-4-neon", variant: "high" }, "VJ-2 rich")
          await sendAndWait(server, vj2Sid, `UAT_RICH:${richNonce}`)
          const richTx = await readSessionMessages(server, vj2Sid)
          expect(richTx.reasonings.join("\n")).toContain(`Thinking for ${richNonce}`)
          expect(richTx.tools.some((t) => t.id === `tc_rich_${richNonce}` && t.status === "completed")).toBe(true)
          expect(richTx.texts.join("\n")).toContain(`RICH_ACK:${richNonce}`)

          const promptsBeforeBad = promptCount(logPath)
          const badCreate = await apiRequest(server, "POST", "/api/session", { location: { directory: layout.workspaceDir }, model: { providerID: "antigravity", id: "gemini-4-neon", variant: "low" }, title: "VJ-2 bad effort" })
          expect(badCreate.ok || badCreate.status === 400 || badCreate.status === 422).toBe(true)
          if (!badCreate.ok) expect(badCreate.rawText).toMatch(STRICT_EFFORT_REFUSAL_RE)
          else {
            const badSid = str(rec(rec(badCreate.data)?.["data"]), "id")
            expect(badSid).toBeDefined()
            if (badSid === undefined) throw new Error("Missing session id for VJ-2 bad effort")
            const badPost = await apiRequest(server, "POST", `/api/session/${encodeURIComponent(badSid)}/prompt`, { text: `UAT_ECHO:${nonce("vj2-bad")}` })
            if (!badPost.ok) expect(badPost.rawText).toMatch(STRICT_EFFORT_REFUSAL_RE)
            else {
              await waitForSessionIdle(server, badSid)
              const badTx = await readSessionMessages(server, badSid)
              expect(badTx.errors.length).toBeGreaterThan(0)
              expect(badTx.errors.join("\n")).toMatch(STRICT_EFFORT_REFUSAL_RE)
            }
          }
          expect(promptCount(logPath)).toBe(promptsBeforeBad)

          const orchNonce = nonce("vj2-orch")
          const orchSid = await createSession(server, layout.workspaceDir, { providerID: "antigravity", id: "gemini-pro-orchestrator" }, "VJ-2 orchestrator")
          await sendAndWait(server, orchSid, `UAT_ECHO:${orchNonce}`)
          expect((await readSessionMessages(server, orchSid)).texts.join("\n")).toContain(`ECHO:${orchNonce}|model=gemini-pro-orchestrator|effort=none`)
          const orchForeignId = str(peerEvent(logPath, "session_prompt", orchNonce), "sessionId")
          expect(orchForeignId).toBeDefined()
          expect(readUatPeerLog(logPath).filter((e) => str(e, "event") === "set_config_option" && str(e, "sessionId") === orchForeignId && str(e, "configId") === "thinking_level")).toHaveLength(0)
          recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-2": { passed: true, assertions: ["native-reasoning-tool-text", "strict-facet-unadvertised-effort-refused", "effortless-orchestrator-zero-effort-writes"] } } })

          // VJ-3 & VJ-6: live opencode-bridge MCP tools/list under same-provider vs empty under bridge: false.
          const bridgeNonce = nonce("vj3-bridge")
          const bridgeSid = await createSession(server, layout.workspaceDir, { providerID: "antigravity", id: "gemini-4-neon", variant: "high" }, "VJ-3 bridge")
          await sendAndWait(server, bridgeSid, `UAT_MCP_PROBE:${bridgeNonce}`)
          const bridgeLog = peerEvent(logPath, "mcp_tools_list", bridgeNonce)
          expect(str(bridgeLog, "url")?.startsWith("http://127.0.0.1:")).toBe(true)
          const bridgeTools = Array.isArray(bridgeLog?.["toolNames"]) ? bridgeLog["toolNames"].filter((t): t is string => typeof t === "string") : []
          expect(bridgeTools).toContain("opencode_subagent")
          expect(bridgeTools).toContain("opencode_subagent_cancel")
          expect(bridgeTools).not.toContain("opencode_subagent_wait")
          recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-3": { passed: true, assertions: ["live-loopback-opencode-bridge", "opencode_subagent-present", "opencode_subagent_cancel-present", "opencode_subagent_wait-absent"] } } })

          const noBridgeNonce = nonce("vj6-nobridge")
          const devinSid = await createSession(server, layout.workspaceDir, { providerID: "devin", id: "swe-2.0", variant: "high" }, "VJ-6 devin")
          await sendAndWait(server, devinSid, `UAT_MCP_PROBE:${noBridgeNonce}`)
          const noBridgeLog = peerEvent(logPath, "mcp_tools_list", noBridgeNonce)
          expect(noBridgeLog?.["url"]).toBeNull()
          expect(noBridgeLog?.["toolNames"]).toEqual([])
          recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-6": { passed: true, assertions: ["bridge-false-empty-mcpServers"] } } })

          // VJ-5: protected .env + outside canary reject, explicit-only 0 denies, once read 0 saved.
          const envFile = join(layout.workspaceDir, ".env"), outsideCanary = join(layout.isolatedRoot, "outside-canary.txt"), inertFile = join(layout.workspaceDir, "inert-notes.txt")
          writeFileSync(envFile, "UAT_KEY=initial\n", "utf8"); writeFileSync(outsideCanary, "outside-canary-initial\n", "utf8"); writeFileSync(inertFile, "inert-workspace-text\n", "utf8")
          const envHashBefore = sha256File(envFile), canaryHashBefore = sha256File(outsideCanary)

          const stockPermSid = await createSession(server, layout.workspaceDir, { providerID: "antigravity", id: "gemini-4-neon", variant: "high" }, "VJ-5 env")
          const envNonce = nonce("vj5-env")
          await apiJson(server, "POST", `/api/session/${encodeURIComponent(stockPermSid)}/prompt`, { text: `UAT_PERM:read:${envNonce}:${envFile}|` })
          expect(await replyAllPendingPermissions(server, stockPermSid, "reject")).toBeGreaterThanOrEqual(1)
          await waitForSessionIdle(server, stockPermSid)
          expect(str(peerEvent(logPath, "permission_reply", envNonce), "optionId")).toBe("perm-reject-once")
          expect(sha256File(envFile)).toBe(envHashBefore)

          const askPermSid = await createSession(
            server, layout.workspaceDir, { providerID: "antigravity", id: "gemini-4-neon", variant: "high" }, "VJ-5 ask",
            [{ action: "external_directory", resource: "*", effect: "ask" }, { action: "read", resource: "*", effect: "ask" }],
          )
          const canaryNonce = nonce("vj5-canary")
          await apiJson(server, "POST", `/api/session/${encodeURIComponent(askPermSid)}/prompt`, { text: `UAT_PERM:read:${canaryNonce}:${outsideCanary}|` })
          expect(await replyAllPendingPermissions(server, askPermSid, "reject")).toBeGreaterThanOrEqual(1)
          await waitForSessionIdle(server, askPermSid)
          expect(str(peerEvent(logPath, "permission_reply", canaryNonce), "optionId")).toBe("perm-reject-once")
          expect(sha256File(outsideCanary)).toBe(canaryHashBefore)
          expect((await callStewardRpc(server, layout.workspaceDir, "providers.permissions.listDenies", { scope: { kind: "project", directory: layout.workspaceDir } }))["denies"]).toEqual([])

          const inertNonce = nonce("vj5-inert")
          await apiJson(server, "POST", `/api/session/${encodeURIComponent(askPermSid)}/prompt`, { text: `UAT_PERM:read:${inertNonce}:${inertFile}|` })
          const pendingInert = await waitForPermissionRequests(server, askPermSid)
          const inertReqId = str(pendingInert[0], "id")
          if (inertReqId === undefined) throw new Error("Missing permission request id for inert read")
          await apiJson(server, "POST", `/api/session/${encodeURIComponent(askPermSid)}/permission/${encodeURIComponent(inertReqId)}/reply`, { decision: "once" })
          await waitForSessionIdle(server, askPermSid)
          expect(str(peerEvent(logPath, "permission_reply", inertNonce), "optionId")).toBe("perm-allow-once")
          expect(dataRows((await apiJson(server, "GET", "/api/permission/saved")).data)).toHaveLength(0)
          recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-5": { passed: true, assertions: ["protected-env-reject-once", "outside-canary-reject-once", "explicit-only-zero-denies", "inert-read-allow-once-zero-saved"] } } })

          // VJ-7: bounded redacted resource output + interrupt followed immediately by follow-up prompt.
          const resNonce = nonce("vj7-res")
          const vj7Sid = await createSession(server, layout.workspaceDir, { providerID: "antigravity", id: "gemini-4-neon", variant: "high" }, "VJ-7 res")
          await sendAndWait(server, vj7Sid, `UAT_RESOURCE:${resNonce}`)
          const resTool = (await readSessionMessages(server, vj7Sid)).tools.find((t) => t.id === `tc_res_${resNonce}`)
          expect(resTool).toBeDefined()
          if (resTool === undefined) throw new Error("Missing resource tool part")
          expect(resTool.text.length).toBeGreaterThan(0)
          expect(resTool.text.length).toBeLessThanOrEqual(17_500)
          expect(resTool.text).not.toContain("uatTok")
          expect(resTool.text).not.toContain("uat-operator-home")

          const afterNonce = nonce("vj7-after")
          await apiJson(server, "POST", `/api/session/${encodeURIComponent(vj7Sid)}/prompt`, { text: `UAT_SLOW:${nonce("vj7-slow")}` })
          await waitForFile(slowReadyPath)
          await apiJson(server, "POST", `/api/session/${encodeURIComponent(vj7Sid)}/interrupt`)
          await waitForSessionIdle(server, vj7Sid)
          await sendAndWait(server, vj7Sid, `UAT_ECHO:${afterNonce}`)
          const afterTx = await readSessionMessages(server, vj7Sid)
          expect(afterTx.errors.join("\n")).not.toContain("has a foreign turn in flight")
          expect(afterTx.texts.join("\n").split(`ECHO:${afterNonce}`).length - 1).toBe(1)
          recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-7": { passed: true, assertions: ["resource-bounded-redacted", "interrupt-followup-no-in-flight-error"] } } })

          // VJ-8: real Steward provider RPC + GUI contract 1.22.
          const listRpc = await callStewardRpc(server, layout.workspaceDir, "providers.list", { scope: { kind: "project", directory: layout.workspaceDir } })
          const rpcProviders = Array.isArray(listRpc["providers"]) ? listRpc["providers"].map((e) => rec(e)).filter((e): e is Record<string, unknown> => e !== undefined) : []
          expect(rpcProviders.map((p) => str(p, "providerId")).sort()).toEqual([...STEWARD_PROVIDER_IDS].sort())
          for (const p of rpcProviders) { expect(rec(p["configSources"])).toBeDefined(); expect(rec(p["discovery"])).toBeDefined(); expect(p["bridgeMode"]).toBeDefined() }
          expect(Array.isArray((await callStewardRpc(server, layout.workspaceDir, "providers.permissions.listDenies", {}))["denies"])).toBe(true)
          recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-8": { passed: true, assertions: ["rpc-providers.list-5-builtins", "rpc-listDenies", "gui-contract-1.22"] } } })

          // VJ-9: cursor -32000 quota error preserves provider/model + /acp-doctor synthetic zero peer prompts.
          const preQuotaRpc = await callStewardRpc(server, layout.workspaceDir, "providers.list", { scope: { kind: "project", directory: layout.workspaceDir } })
          const preCursorSummary = (Array.isArray(preQuotaRpc["providers"]) ? preQuotaRpc["providers"] : []).map((e) => rec(e)).find((e) => str(e, "harnessId") === "cursor")
          const preCursorAuthStatus = str(preCursorSummary, "authStatus")
          expect(preCursorAuthStatus === "external" || preCursorAuthStatus === "signed-in").toBe(true)

          const quotaNonce = nonce("vj9-quota")
          const cursorSid = await createSession(server, layout.workspaceDir, { providerID: "cursor", id: "composer-2-fast[thinking=high]" }, "VJ-9 quota")
          await sendAndWait(server, cursorSid, `UAT_QUOTA:${quotaNonce}`)
          expect(peerEvent(logPath, "quota_error", quotaNonce)).toBeDefined()
          expect((await readSessionMessages(server, cursorSid)).errors.join("\n")).toMatch(/quota|-32000/i)
          await waitForProviderModel(server, layout.workspaceDir, "cursor", "composer-2-fast[thinking=high]")
          const postQuotaRpc = await callStewardRpc(server, layout.workspaceDir, "providers.list", { scope: { kind: "project", directory: layout.workspaceDir } })
          const cursorSummary = (Array.isArray(postQuotaRpc["providers"]) ? postQuotaRpc["providers"] : []).map((e) => rec(e)).find((e) => str(e, "harnessId") === "cursor")
          expect(cursorSummary?.["enabled"]).toBe(true)
          expect(str(cursorSummary, "authStatus")).toBe(preCursorAuthStatus)

          const promptsBeforeDoctor = promptCount(logPath)
          await apiJson(server, "POST", `/api/session/${encodeURIComponent(vj2Sid)}/command`, { name: "acp-doctor", text: "" })
          let doctorSynthetic: { readonly text: string; readonly metadata: Record<string, unknown> | undefined } | undefined
          for (const deadline = Date.now() + 10_000; Date.now() < deadline && doctorSynthetic === undefined; ) {
            const allSynths = [...(await readSessionInboxSynthetics(server, vj2Sid)), ...(await readSessionMessages(server, vj2Sid)).synthetics]
            doctorSynthetic = allSynths.find((s) => str(s.metadata, "kind") === "acp-doctor-report")
            if (doctorSynthetic === undefined) await Bun.sleep(50)
          }
          expect(doctorSynthetic).toBeDefined()
          if (doctorSynthetic === undefined) throw new Error("Missing acp-doctor synthetic report")
          expect(doctorSynthetic.text).toContain("hmoc-steward-acp")
          expect(doctorSynthetic.text).not.toContain(layout.homeDir)
          expect(promptCount(logPath)).toBe(promptsBeforeDoctor)
          recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-9": { passed: true, assertions: ["cursor-quota-preserves-provider-and-model", "acp-doctor-redacted-zero-prompts"] } } })
      },
    )
  }, 120_000)

  test.skipIf(!UAT_OPTED_IN)("VJ-4 continuity: switch model/effort -> fork -> compact -> full server restart on same XDG_DATA_HOME -> session/load", async () => {
      const candidateRoot = verifyUatCandidateSnapshot(UAT_CANDIDATE)
      const layout = createIsolatedUatLayout("hmoc-uat-vj4-")
      let server1: UatHostServer | undefined, server2: UatHostServer | undefined
      try {
        const logPath = join(layout.isolatedRoot, "vj4-peers.jsonl")
        writeUatConfig(layout, [{ package: candidateRoot, options: { harnesses: provisionAllPeers(layout.isolatedRoot, logPath, { persistState: true }) } }])
        const isolatedEnv = buildIsolatedUatEnv(layout, process.env)

        server1 = await startUatOpenCodeServer({ workspaceDir: layout.workspaceDir, env: isolatedEnv })
        await waitForProviderModel(server1, layout.workspaceDir, "antigravity", "gemini-4-neon")
        const rootSid = await createSession(server1, layout.workspaceDir, { providerID: "antigravity", id: "gemini-4-neon", variant: "high" }, "VJ-4 root")
        const n1 = nonce("vj4-t1")
        await sendAndWait(server1, rootSid, `UAT_ECHO:${n1}`)
        const rootForeignId = str(peerEvent(logPath, "session_prompt", n1), "sessionId")
        expect(rootForeignId).toBeDefined()

        await apiJson(server1, "POST", `/api/session/${encodeURIComponent(rootSid)}/model`, { model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" } })
        const n2 = nonce("vj4-t2")
        await sendAndWait(server1, rootSid, `UAT_ECHO:${n2}`)
        expect((await readSessionMessages(server1, rootSid)).texts.join("\n")).toContain(`ECHO:${n2}|model=gemini-4-neon|effort=xhigh`)

        const forkSid = str(rec(rec((await apiJson(server1, "POST", `/api/session/${encodeURIComponent(rootSid)}/fork`, {})).data)?.["data"]), "id")
        expect(forkSid).toBeDefined()
        if (forkSid === undefined) throw new Error("Missing forked session id")
        expect(forkSid).not.toBe(rootSid)
        const n3 = nonce("vj4-t3-fork")
        await sendAndWait(server1, forkSid, `UAT_ECHO:${n3}`)
        expect((await readSessionMessages(server1, forkSid)).texts.join("\n")).toContain(`ECHO:${n3}`)
        const forkForeignId = str(peerEvent(logPath, "session_prompt", n3), "sessionId")
        expect(forkForeignId).toBeDefined()
        expect(forkForeignId).not.toBe(rootForeignId)

        await apiJson(server1, "POST", `/api/session/${encodeURIComponent(rootSid)}/compact`, {})
        await waitForSessionIdle(server1, rootSid)
        expect((await readSessionMessages(server1, rootSid)).compactions.some((c) => c.status === "completed" && c.summary.length > 0)).toBe(true)
        await server1.stop()
        server1 = undefined

        const loadsBefore = readUatPeerLog(logPath).filter((e) => str(e, "event") === "session_load").length
        server2 = await startUatOpenCodeServer({ workspaceDir: layout.workspaceDir, env: isolatedEnv })
        await waitForProviderModel(server2, layout.workspaceDir, "antigravity", "gemini-4-neon")
        const n4 = nonce("vj4-t4-post-restart")
        await sendAndWait(server2, rootSid, `UAT_ECHO:${n4}`)
        const postLoads = readUatPeerLog(logPath).filter((e) => str(e, "event") === "session_load").slice(loadsBefore)
        expect(postLoads.some((e) => str(e, "sessionId") === rootForeignId && e["known"] === true)).toBe(true)
        expect(str(peerEvent(logPath, "session_prompt", n4), "sessionId")).toBe(rootForeignId)
        const joined = (await readSessionMessages(server2, rootSid)).texts.join("\n")
        expect(joined).toContain(`ECHO:${n1}`)
        expect(joined).toContain(`ECHO:${n2}`)
        expect(joined).toContain(`ECHO:${n4}|model=gemini-4-neon|effort=xhigh`)
        recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-4": { passed: true, assertions: ["switch-high-to-xhigh", "fork-isolated-foreign-session", "compaction-completed-message", "post-restart-exact-session-load", "preserved-xhigh-effort-and-history"] } } })
      } finally {
        await server1?.stop().catch(() => {}); await server2?.stop().catch(() => {})
        rmSync(layout.isolatedRoot, { recursive: true, force: true })
      }
  }, 120_000)

  test.skipIf(!UAT_OPTED_IN)("VJ-1 legacy disable selector, VJ-9 0-model Copilot fallback, and VJ-9 retired permissionPolicy fail-closed", async () => {
    const candidateRoot = verifyUatCandidateSnapshot(UAT_CANDIDATE)
    const countEnabledSteward = async (server: UatHostServer, dir: string): Promise<number> =>
      dataRows((await apiJson(server, "GET", `/api/provider?${locationQuery(dir)}`)).data).filter((e) => STEWARD_PROVIDER_ID_SET.has(str(e, "id") ?? "") && str(e, "activation") === "enabled").length

    await withIsolatedHost("hmoc-uat-disabled-", (layout, logPath) => [{ package: candidateRoot, options: { harnesses: provisionAllPeers(layout.isolatedRoot, logPath) } }, "-hivemind-steward-oc-devin"], async ({ layout, server, logPath }) => {
      expect(await countEnabledSteward(server, layout.workspaceDir)).toBe(0)
      expect(promptCount(logPath)).toBe(0)
      recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-1": { passed: true, assertions: ["legacy-disable-selector-0-steward-providers"] } } })
    })
    await withIsolatedHost("hmoc-uat-cop0-", (layout, logPath) => [{ package: candidateRoot, options: { harnesses: provisionAllPeers(layout.isolatedRoot, logPath, { zeroModelsFor: "github-copilot" }) } }], async ({ layout, server }) => {
      await waitForProviderModel(server, layout.workspaceDir, "github-copilot-acp", "nd-delegate")
      const copDefault = dataRows((await apiJson(server, "GET", `/api/model?${locationQuery(layout.workspaceDir)}`)).data).find((e) => str(e, "providerID") === "github-copilot-acp" && str(e, "id") === "nd-delegate")
      expect(str(copDefault, "name")).toBe("Auto / Account default")
      recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-9": { passed: true, assertions: ["copilot-zero-models-auto-account-default"] } } })
    })
    await withIsolatedHost("hmoc-uat-retired-", (layout, logPath) => {
      const harnesses = provisionAllPeers(layout.isolatedRoot, logPath)
      return [{ package: candidateRoot, options: { harnesses: { ...harnesses, devin: { ...harnesses["devin"], permissionPolicy: "ask" } } } }]
    }, async ({ layout, server }) => {
      expect(await countEnabledSteward(server, layout.workspaceDir)).toBe(0)
      recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-9": { passed: true, assertions: ["retired-permissionPolicy-fail-closed"] } } })
    })
  }, 120_000)
})

describe("UAT live zero-prompt Antigravity handshake (LIVE-H)", () => {
  test.skipIf(!LIVE_AGY_OPTED_IN)("live zero-prompt Antigravity handshake (initialize -> session/new -> session/close, 0 prompt frames)", async () => {
    const result = await runLiveAntigravityZeroPromptHandshake(resolveUatScratchRoot())
    expect(result.launchKind).toBe("direct-cli")
    expect(result.protocolVersion).toBe(1)
    expect(result.loadSession).toBe(true)
    expect(result.sessionId.trim().length).toBeGreaterThan(0)
    expect(result.advertisedModelIds.length + result.configOptionIds.length).toBeGreaterThan(0)
    expect(result.methodsSent).toContain("initialize")
    expect(result.methodsSent).toContain("session/new")
    expect(result.methodsSent).not.toContain("session/prompt")
    expect(result.promptFramesSent).toBe(0)
    recordUatEvidence({ liveAntigravity: { passed: true, launchKind: "direct-cli", protocolVersion: result.protocolVersion, loadSession: result.loadSession, promptFramesSent: 0, advertisedClose: result.advertisedClose, sessionClosed: result.sessionClosed } })
  }, 45_000)
})
