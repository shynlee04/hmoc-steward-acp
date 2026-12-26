import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { isWindowsPlatform, resolveCrossOsEnv, terminateSubprocess } from "../../src/cross-os-platform"
import { resolveOwnedTarget, verifyOwnedProcessGroup, type OwnedProcessTarget } from "./uat-live-antigravity"
import { UAT_PROVIDER_ROWS, readUatPeerLog, writeUatPeerScript, type UatHarnessId } from "./uat-scripted-peer"

export const ALLOWED_UAT_BASE_ENV_KEYS = ["PATH", "TMPDIR", "LANG", "LC_ALL", "TERM"] as const
export const UAT_EVIDENCE_ENV = "HMOC_UAT_EVIDENCE_PATH"
const MAX_STDERR_BYTES = 8_192

export interface UatIsolatedLayout {
  readonly isolatedRoot: string; readonly workspaceDir: string; readonly homeDir: string
  readonly configDir: string; readonly xdgConfigDir: string; readonly dataDir: string
  readonly cacheDir: string; readonly stateDir: string; readonly appDataDir: string
  readonly localAppDataDir: string; readonly bridgeJournalPath: string
}
export interface UatHostServer { readonly url: string; readonly authHeader: string; readonly stop: () => Promise<void> }
export interface UatToolPart { readonly id: string; readonly name: string; readonly status: string; readonly text: string; readonly errorText: string }
export interface UatSyntheticRow { readonly text: string; readonly description: string; readonly metadata: Record<string, unknown> | undefined }
export interface UatCompactionRow { readonly status: string; readonly summary: string; readonly reason: string }
export interface UatSessionTranscript {
  readonly rows: readonly Record<string, unknown>[]; readonly texts: readonly string[]; readonly reasonings: readonly string[]
  readonly tools: readonly UatToolPart[]; readonly synthetics: readonly UatSyntheticRow[]; readonly compactions: readonly UatCompactionRow[]
  readonly errors: readonly string[]; readonly idleCount: number
}
export interface UatJourneyEvidence { readonly passed: boolean; readonly assertions: readonly string[] }
export interface UatLiveAntigravityEvidence {
  readonly passed: boolean; readonly launchKind: "direct-cli"; readonly protocolVersion: number
  readonly loadSession: boolean; readonly promptFramesSent: 0; readonly advertisedClose: boolean; readonly sessionClosed: boolean
}
export interface UatEvidenceDocument {
  readonly schemaVersion: 1; readonly candidate: string | null
  readonly journeys: Record<string, UatJourneyEvidence>; readonly liveAntigravity?: UatLiveAntigravityEvidence
}
export interface UatEvidencePatch {
  readonly candidate?: string | null; readonly journeys?: Readonly<Record<string, UatJourneyEvidence>>
  readonly liveAntigravity?: UatLiveAntigravityEvidence
}

export const rec = (value: unknown): Record<string, unknown> | undefined =>
  typeof value !== "object" || value === null || Array.isArray(value) ? undefined : Object.fromEntries(Object.entries(value))

export const str = (obj: Record<string, unknown> | undefined, key: string): string | undefined => {
  const value = obj?.[key]
  return typeof value === "string" ? value : undefined
}

export const dataRows = (envelope: unknown): readonly Record<string, unknown>[] => {
  const raw = rec(envelope)?.["data"]
  if (!Array.isArray(raw)) throw new Error("Malformed OpenCode response envelope: missing array data")
  return raw.map((item) => {
    const entry = rec(item)
    if (entry === undefined) throw new Error("Malformed OpenCode response envelope: non-object item in data array")
    return entry
  })
}

export const redactUatErrorText = (raw: string): string =>
  raw
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "[REDACTED_AUTH]")
    .replace(/(?:\/(?:Users|home)\/[^/\s"'`]+|[A-Za-z]:\\Users\\[^\\\s"'`]+)/g, "~")
    .slice(0, 800)

export const resolveUatScratchRoot = (env: Readonly<Record<string, string | undefined>> = process.env): string => {
  const raw = env["HMOC_UAT_SCRATCH_ROOT"]
  if (raw !== undefined && raw.trim() !== "") {
    if (/[\0\r\n]/.test(raw)) throw new Error("HMOC_UAT_SCRATCH_ROOT contains forbidden control characters")
    const trimmed = raw.trim()
    if (!isAbsolute(trimmed)) throw new Error(`HMOC_UAT_SCRATCH_ROOT must be an absolute path; received "${trimmed}"`)
    const base = resolve(trimmed)
    if (existsSync(base)) {
      if (!statSync(base).isDirectory()) throw new Error("HMOC_UAT_SCRATCH_ROOT path exists and is not a directory")
    } else mkdirSync(base, { recursive: true })
    return base
  }
  const base = tmpdir()
  mkdirSync(base, { recursive: true })
  return base
}

export const resolveUatEvidencePath = (env: Readonly<Record<string, string | undefined>> = process.env): string | undefined => {
  const raw = env[UAT_EVIDENCE_ENV]
  if (raw === undefined || raw.trim() === "") return undefined
  if (/[\0\r\n]/.test(raw)) throw new Error(`${UAT_EVIDENCE_ENV} contains forbidden control characters`)
  const trimmed = raw.trim()
  if (!isAbsolute(trimmed)) throw new Error(`${UAT_EVIDENCE_ENV} must be an absolute path`)
  return resolve(trimmed)
}

const parseLiveEvidence = (raw: Record<string, unknown> | undefined): UatLiveAntigravityEvidence | undefined => {
  if (
    raw === undefined || typeof raw["passed"] !== "boolean" || raw["launchKind"] !== "direct-cli" ||
    typeof raw["protocolVersion"] !== "number" || typeof raw["loadSession"] !== "boolean" ||
    raw["promptFramesSent"] !== 0 || typeof raw["advertisedClose"] !== "boolean" || typeof raw["sessionClosed"] !== "boolean"
  ) return undefined
  return {
    passed: raw["passed"], launchKind: "direct-cli", protocolVersion: raw["protocolVersion"],
    loadSession: raw["loadSession"], promptFramesSent: 0, advertisedClose: raw["advertisedClose"], sessionClosed: raw["sessionClosed"],
  }
}

export const recordUatEvidence = (
  patch: UatEvidencePatch,
  env: Readonly<Record<string, string | undefined>> = process.env,
): UatEvidenceDocument | undefined => {
  const target = resolveUatEvidencePath(env)
  if (target === undefined) return undefined
  let candidate: string | null = null
  const journeys: Record<string, UatJourneyEvidence> = {}
  let liveAntigravity: UatLiveAntigravityEvidence | undefined
  if (existsSync(target)) {
    const existing = rec(JSON.parse(readFileSync(target, "utf8")))
    if (existing !== undefined && existing["schemaVersion"] === 1) {
      if (typeof existing["candidate"] === "string" || existing["candidate"] === null) candidate = existing["candidate"]
      for (const [k, v] of Object.entries(rec(existing["journeys"]) ?? {})) {
        const j = rec(v)
        if (j !== undefined && typeof j["passed"] === "boolean" && Array.isArray(j["assertions"])) {
          journeys[k] = { passed: j["passed"], assertions: j["assertions"].filter((a): a is string => typeof a === "string") }
        }
      }
      liveAntigravity = parseLiveEvidence(rec(existing["liveAntigravity"]))
    }
  }
  if (patch.candidate !== undefined) candidate = patch.candidate
  for (const [k, next] of Object.entries(patch.journeys ?? {})) {
    const prev = journeys[k]
    journeys[k] = {
      passed: prev === undefined ? next.passed : prev.passed && next.passed,
      assertions: prev === undefined ? [...next.assertions] : [...new Set([...prev.assertions, ...next.assertions])],
    }
  }
  if (patch.liveAntigravity !== undefined) liveAntigravity = patch.liveAntigravity
  const doc: UatEvidenceDocument = { schemaVersion: 1, candidate, journeys, ...(liveAntigravity === undefined ? {} : { liveAntigravity }) }
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, "utf8")
    renameSync(tmp, target)
  } catch (err) {
    try { rmSync(tmp, { force: true }) } catch {}
    throw err
  }
  return doc
}

export const createIsolatedUatLayout = (prefix = "hmoc-uat-", scratchRoot: string = resolveUatScratchRoot()): UatIsolatedLayout => {
  const isolatedRoot = resolve(mkdtempSync(join(scratchRoot, prefix)))
  const d = (name: string): string => { const p = join(isolatedRoot, name); mkdirSync(p, { recursive: true }); return p }
  return {
    isolatedRoot, workspaceDir: d("workspace"), homeDir: d("home"), configDir: d("opencode-config"),
    xdgConfigDir: d("xdg-config"), dataDir: d("xdg-data"), cacheDir: d("xdg-cache"), stateDir: d("xdg-state"),
    appDataDir: d("appdata"), localAppDataDir: d("localappdata"), bridgeJournalPath: join(isolatedRoot, "bridge-journal.jsonl"),
  }
}

export const buildIsolatedUatEnv = (
  layout: UatIsolatedLayout,
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> => {
  const env: Record<string, string> = {}
  for (const key of ALLOWED_UAT_BASE_ENV_KEYS) {
    const value = sourceEnv[key]
    if (value !== undefined && value.length > 0) env[key] = value
  }
  Object.assign(env, {
    HOME: layout.homeDir, USERPROFILE: layout.homeDir, OPENCODE_TEST_HOME: layout.homeDir,
    XDG_CONFIG_HOME: layout.xdgConfigDir, XDG_DATA_HOME: layout.dataDir, XDG_CACHE_HOME: layout.cacheDir,
    XDG_STATE_HOME: layout.stateDir, APPDATA: layout.appDataDir, LOCALAPPDATA: layout.localAppDataDir,
    OPENCODE_CONFIG_DIR: layout.configDir, OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_CONFIG_PROJECT_DISABLE: "1", ND_BRIDGE_LOG: layout.bridgeJournalPath, HMOC_CANCEL_SETTLE_MS: "500",
  })
  delete env["OPENCODE_CONFIG"]
  delete env["OPENCODE_CONFIG_CONTENT"]
  return env
}

export const verifyUatCandidateSnapshot = (candidatePath: string): string => {
  const trimmed = candidatePath.trim()
  if (trimmed === "" || !isAbsolute(trimmed)) throw new Error(`HMOC_UAT_CANDIDATE must be an absolute snapshot path; received "${candidatePath}"`)
  const resolved = resolve(trimmed)
  if (!existsSync(resolved)) throw new Error(`HMOC_UAT_CANDIDATE path does not exist: ${resolved}`)
  const pkgPath = join(resolved, "package.json")
  if (!existsSync(pkgPath)) throw new Error(`HMOC_UAT_CANDIDATE is missing package.json at ${pkgPath}`)
  let parsed: unknown
  try { parsed = JSON.parse(readFileSync(pkgPath, "utf8")) } catch { throw new Error(`HMOC_UAT_CANDIDATE package.json at ${pkgPath} is not valid JSON`) }
  const name = str(rec(parsed), "name")
  if (name === undefined || name.trim() === "") throw new Error(`HMOC_UAT_CANDIDATE package.json at ${pkgPath} has no valid package name`)
  return realpathSync(resolved)
}

export const writeUatConfig = (layout: UatIsolatedLayout, plugins: readonly unknown[]): void => {
  writeFileSync(join(layout.configDir, "opencode.json"), `${JSON.stringify({ $schema: "https://opencode.ai/config.json", plugins }, null, 2)}\n`, "utf8")
}

export const locationQuery = (workspaceDir: string): string => `location%5Bdirectory%5D=${encodeURIComponent(workspaceDir)}`

export const startUatOpenCodeServer = async (input: { readonly workspaceDir: string; readonly env: Record<string, string> }): Promise<UatHostServer> => {
  const osCtx = resolveCrossOsEnv()
  const detached = !isWindowsPlatform(osCtx.platform)
  const password = randomBytes(24).toString("base64url")
  const proc = Bun.spawn(["opencode", "serve", "--stdio", "--port", "0"], {
    cwd: input.workspaceDir, env: { ...input.env, OPENCODE_PASSWORD: password },
    stdin: "pipe", stdout: "pipe", stderr: "pipe", ...(detached ? { detached: true } : {}),
  })
  let ownedTarget: OwnedProcessTarget = resolveOwnedTarget(detached, proc.pid, detached ? proc.pid : null, process.pid, osCtx.platform)
  let stderrRolling = ""
  let captureStderr = true
  void (async () => {
    const reader = proc.stderr.getReader()
    const dec = new TextDecoder()
    for (;;) {
      const next = await reader.read().catch(() => ({ done: true as const, value: undefined }))
      if (next.done) break
      if (captureStderr && next.value !== undefined) stderrRolling = (stderrRolling + dec.decode(next.value, { stream: true })).slice(-MAX_STDERR_BYTES)
    }
  })()

  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    captureStderr = false
    try { proc.stdin.end() } catch {}
    const safeGroupId =
      ownedTarget.kind === "group" && !isWindowsPlatform(osCtx.platform) && proc.pid !== undefined && ownedTarget.processGroupId === proc.pid
        ? ownedTarget.processGroupId
        : undefined
    await terminateSubprocess(proc, { ctx: osCtx, graceMs: 3_000, stageMs: 1_000, settleMs: 2_000, ...(safeGroupId !== undefined ? { processGroupId: safeGroupId } : {}) }).catch(() => {})
  }

  const stdoutReader = proc.stdout.getReader()
  const dec = new TextDecoder()
  const TIMED_OUT = Symbol("readiness-timeout")
  let buffer = ""
  let readyUrl: string | undefined
  try {
    ownedTarget = await verifyOwnedProcessGroup(proc, ownedTarget, { timeoutMs: 1_000 })
    const deadline = Date.now() + 20_000
    while (readyUrl === undefined) {
      const waitMs = deadline - Date.now()
      if (waitMs <= 0) throw new Error(`opencode serve readiness timed out; stderr=${redactUatErrorText(stderrRolling)}`)
      let timer: ReturnType<typeof setTimeout> | undefined
      const next = await Promise.race([
        stdoutReader.read(),
        new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), waitMs) }),
      ]).finally(() => { if (timer !== undefined) clearTimeout(timer) })
      if (next === TIMED_OUT) throw new Error(`opencode serve readiness timed out; stderr=${redactUatErrorText(stderrRolling)}`)
      if (next.done || next.value === undefined) throw new Error(`opencode serve exited before readiness; stderr=${redactUatErrorText(stderrRolling)}`)
      buffer += dec.decode(next.value, { stream: true })
      const nl = buffer.indexOf("\n")
      if (nl >= 0) readyUrl = str(rec(JSON.parse(buffer.slice(0, nl).trim())), "url")
    }
    captureStderr = false
    void (async () => { for (;;) if ((await stdoutReader.read().catch(() => ({ done: true as const, value: undefined }))).done) break })()
    // Write isolated Service.discover() registration inside XDG_STATE_HOME so
    // Steward's work-events SSE feed resolves this ephemeral --stdio server.
    const stateHome = input.env["XDG_STATE_HOME"]
    if (stateHome !== undefined && proc.pid !== undefined) {
      const svcDir = join(stateHome, "opencode")
      mkdirSync(svcDir, { recursive: true })
      writeFileSync(join(svcDir, "service.json"), `${JSON.stringify({ url: readyUrl, pid: proc.pid, password })}\n`, "utf8")
    }
  } catch (err) {
    try { await stdoutReader.cancel() } catch {}
    await stop()
    throw err
  }
  return { url: readyUrl, authHeader: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`, stop }
}

export const apiRequest = async (
  server: UatHostServer, method: "GET" | "POST", path: string, body?: Record<string, unknown>, timeoutMs = 20_000,
): Promise<{ readonly status: number; readonly ok: boolean; readonly data: unknown; readonly rawText: string }> => {
  const res = await fetch(`${server.url}${path}`, {
    method,
    headers: { authorization: server.authHeader, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (res.status === 204) return { status: 204, ok: true, data: undefined, rawText: "" }
  const rawText = await res.text()
  let data: unknown
  try { data = rawText.trim() === "" ? undefined : JSON.parse(rawText) } catch { data = undefined }
  return { status: res.status, ok: res.ok, data, rawText }
}

export const apiJson = async (
  server: UatHostServer, method: "GET" | "POST", path: string, body?: Record<string, unknown>, timeoutMs = 20_000,
): Promise<{ readonly status: number; readonly data: unknown }> => {
  const resp = await apiRequest(server, method, path, body, timeoutMs)
  if (!resp.ok) throw new Error(`OpenCode HTTP ${method} ${path} failed (${resp.status}): ${redactUatErrorText(resp.rawText)}`)
  return { status: resp.status, data: resp.data }
}

export const callStewardRpc = async (
  server: UatHostServer, workspaceDir: string, method: string, input: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
  const resp = await apiJson(server, "POST", `/api/rpc/hmoc-steward.providers/${encodeURIComponent(method)}?${locationQuery(workspaceDir)}`, { input })
  const envelope = rec(resp.data)
  const output = rec(envelope?.["output"]) ?? envelope
  if (output === undefined) throw new Error(`Steward RPC ${method} returned non-object payload`)
  return output
}

export const waitForFile = async (filePath: string, timeoutMs = 15_000): Promise<void> => {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
    if (existsSync(filePath)) return
    await Bun.sleep(25)
  }
  throw new Error(`Timed out waiting for file: ${redactUatErrorText(filePath)}`)
}

export const waitForProviderModel = async (
  server: UatHostServer, workspaceDir: string, providerID: string, expectedModelId: string, timeoutMs = 25_000,
): Promise<void> => {
  const query = locationQuery(workspaceDir)
  let lastIds: string[] = []
  let lastModels: string[] = []
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
    const [providerResp, modelResp] = await Promise.all([apiJson(server, "GET", `/api/provider?${query}`), apiJson(server, "GET", `/api/model?${query}`)])
    const providers = dataRows(providerResp.data)
    const providerRow = providers.find((e) => str(e, "id") === providerID)
    lastIds = providers.map((e) => str(e, "id") ?? "")
    const providerModels = dataRows(modelResp.data).filter((e) => str(e, "providerID") === providerID)
    lastModels = providerModels.map((e) => str(e, "id") ?? "")
    if (providerRow !== undefined && str(providerRow, "activation") === "enabled" && providerModels.some((e) => str(e, "id") === expectedModelId && str(e, "status") === "active" && e["enabled"] === true)) return
    await Bun.sleep(100)
  }
  throw new Error(`Timed out waiting for ${providerID}/${expectedModelId}; providers=${JSON.stringify(lastIds)}, models=${JSON.stringify(lastModels)}`)
}

const readActiveSessionMap = async (server: UatHostServer): Promise<Record<string, unknown>> => {
  const activeData = rec(rec((await apiJson(server, "GET", "/api/session/active")).data)?.["data"])
  if (activeData === undefined) throw new Error("Malformed GET /api/session/active response envelope")
  return activeData
}

export const waitForSessionIdle = async (server: UatHostServer, sessionID: string, timeoutMs = 20_000): Promise<void> => {
  await apiJson(server, "POST", `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`, undefined, timeoutMs)
  for (const deadline = Date.now() + 5_000; Date.now() < deadline; ) {
    if ((await readActiveSessionMap(server))[sessionID] === undefined) return
    await Bun.sleep(25)
  }
  throw new Error(`Timed out waiting for session ${sessionID} to become idle`)
}

export const readSessionMessages = async (server: UatHostServer, sessionID: string): Promise<UatSessionTranscript> => {
  const rows = dataRows((await apiJson(server, "GET", `/api/session/${encodeURIComponent(sessionID)}/message?order=asc&limit=200`)).data)
  const texts: string[] = [], reasonings: string[] = [], tools: UatToolPart[] = [], synthetics: UatSyntheticRow[] = [], compactions: UatCompactionRow[] = [], errors: string[] = []
  let idleCount = 0
  const pushErr = (raw: unknown): void => { const e = rec(raw); if (e !== undefined) errors.push(str(e, "message") ?? JSON.stringify(e)) }
  for (const msg of rows) {
    const msgType = str(msg, "type")
    if (msgType === "idle") { idleCount += 1; pushErr(msg["error"]); continue }
    if (msgType === "compaction") {
      compactions.push({ status: str(msg, "status") ?? "", summary: str(msg, "summary") ?? "", reason: str(msg, "reason") ?? "" })
      pushErr(msg["error"]); continue
    }
    if (msgType === "synthetic") {
      const p = rec(msg["payload"])
      synthetics.push({ text: str(msg, "text") ?? str(p, "text") ?? "", description: str(msg, "description") ?? str(p, "description") ?? "", metadata: rec(msg["metadata"]) ?? rec(p?.["metadata"]) })
      continue
    }
    if (msgType !== "assistant") continue
    pushErr(msg["error"])
    for (const rawPart of Array.isArray(msg["content"]) ? msg["content"] : []) {
      const part = rec(rawPart), partType = str(part, "type")
      if (partType === "text" || partType === "reasoning") {
        const text = str(part, "text")
        if (text !== undefined && text.length > 0) (partType === "text" ? texts : reasonings).push(text)
      } else if (partType === "tool") {
        const state = rec(part?.["state"]), sc = state?.["content"], errObj = rec(state?.["error"])
        const text = Array.isArray(sc) ? sc.map((c) => str(rec(c), "text") ?? "").filter(Boolean).join("\n") : ""
        tools.push({ id: str(part, "id") ?? "", name: str(part, "name") ?? "", status: str(state, "status") ?? "unknown", text, errorText: str(errObj, "message") ?? (errObj !== undefined ? JSON.stringify(errObj) : "") })
      }
    }
  }
  return { rows, texts, reasonings, tools, synthetics, compactions, errors, idleCount }
}

export const readSessionInboxSynthetics = async (server: UatHostServer, sessionID: string): Promise<readonly UatSyntheticRow[]> =>
  dataRows((await apiJson(server, "GET", `/api/session/${encodeURIComponent(sessionID)}/inbox`)).data)
    .filter((row) => str(row, "type") === "synthetic")
    .map((row) => {
      const payload = rec(row["payload"])
      return { text: str(payload, "text") ?? "", description: str(payload, "description") ?? "", metadata: rec(payload?.["metadata"]) }
    })

export const waitForProviderInactive = async (
  server: UatHostServer, workspaceDir: string, providerID: string, timeoutMs = 20_000,
): Promise<void> => {
  const query = locationQuery(workspaceDir)
  let lastActivation: string | undefined
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
    const providerRow = dataRows((await apiJson(server, "GET", `/api/provider?${query}`)).data).find((e) => str(e, "id") === providerID)
    lastActivation = providerRow === undefined ? "absent" : (str(providerRow, "activation") ?? "unknown")
    if (providerRow === undefined || str(providerRow, "activation") !== "enabled") return
    await Bun.sleep(100)
  }
  throw new Error(`Timed out waiting for ${providerID} to become inactive; activation=${String(lastActivation)}`)
}

export const waitForPendingForms = async (
  server: UatHostServer, sessionID: string, timeoutMs = 15_000,
): Promise<readonly Record<string, unknown>[]> => {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
    const list = dataRows((await apiJson(server, "GET", `/api/session/${encodeURIComponent(sessionID)}/form`)).data)
    if (list.length > 0) return list
    await Bun.sleep(40)
  }
  throw new Error(`Timed out waiting for pending form on session ${sessionID}`)
}

export const encodeBase64Json = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64")

export const waitForPermissionRequests = async (server: UatHostServer, sessionID: string, timeoutMs = 15_000): Promise<readonly Record<string, unknown>[]> => {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
    const list = dataRows((await apiJson(server, "GET", `/api/session/${encodeURIComponent(sessionID)}/permission`)).data)
    if (list.length > 0) return list
    await Bun.sleep(40)
  }
  throw new Error(`Timed out waiting for pending permission request on session ${sessionID}`)
}

export const createSession = async (
  server: UatHostServer, workspaceDir: string,
  model: { readonly providerID: string; readonly id: string; readonly variant?: string }, title: string,
  permissions?: readonly { readonly action: string; readonly resource: string; readonly effect: "allow" | "ask" | "deny" }[],
): Promise<string> => {
  const resp = await apiJson(server, "POST", "/api/session", { location: { directory: workspaceDir }, model, title, ...(permissions === undefined ? {} : { permissions }) })
  const id = str(rec(rec(resp.data)?.["data"]), "id")
  if (id === undefined) throw new Error(`POST /api/session returned no id for ${title}`)
  return id
}

export const sendAndWait = async (server: UatHostServer, sessionID: string, text: string): Promise<void> => {
  await apiJson(server, "POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, { text })
  await waitForSessionIdle(server, sessionID)
}

export const replyAllPendingPermissions = async (server: UatHostServer, sessionID: string, decision: "once" | "reject"): Promise<number> => {
  let replied = 0
  const seen = new Set<string>()
  let idleSeenAt: number | undefined
  for (const deadline = Date.now() + 15_000; Date.now() < deadline; ) {
    const activeMap = await readActiveSessionMap(server)
    const list = dataRows((await apiJson(server, "GET", `/api/session/${encodeURIComponent(sessionID)}/permission`)).data)
    if (list.length > 0) {
      idleSeenAt = undefined
      for (const item of list) {
        const reqID = str(item, "id")
        if (reqID === undefined || seen.has(reqID)) continue
        seen.add(reqID)
        await apiJson(server, "POST", `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(reqID)}/reply`, { decision })
        replied += 1
      }
      await Bun.sleep(40); continue
    }
    const isIdle = activeMap[sessionID] === undefined
    if (replied > 0 && isIdle) return replied
    if (replied === 0 && isIdle) { idleSeenAt ??= Date.now(); if (Date.now() - idleSeenAt > 1_500) break }
    await Bun.sleep(40)
  }
  if (replied === 0) throw new Error(`No permission requests arrived for session ${sessionID}`)
  return replied
}

const TIER1_HARNESS_IDS: ReadonlySet<UatHarnessId> = new Set(["antigravity", "cursor", "devin"])

export const provisionTier1Peers = (
  isolatedRoot: string, logPath: string,
  opts: { readonly bridgeOverrides?: Partial<Record<UatHarnessId, boolean | "same-provider">>; readonly slowReadyPath?: string; readonly resourceFixturePath?: string; readonly persistState?: boolean } = {},
): Record<string, { readonly bin: string; readonly bridge: boolean | "same-provider" }> => {
  const harnesses: Record<string, { readonly bin: string; readonly bridge: boolean | "same-provider" }> = {}
  for (const row of UAT_PROVIDER_ROWS) {
    if (!TIER1_HARNESS_IDS.has(row.harnessId)) continue
    const statePath = opts.persistState === true ? join(isolatedRoot, `peer-state-${row.harnessId}.json`) : undefined
    const bin = writeUatPeerScript(isolatedRoot, {
      row, logPath,
      ...(statePath === undefined ? {} : { statePath }),
      ...(row.harnessId === "antigravity" && opts.slowReadyPath !== undefined ? { slowReadyPath: opts.slowReadyPath } : {}),
      ...(row.harnessId === "antigravity" && opts.resourceFixturePath !== undefined ? { resourceFixturePath: opts.resourceFixturePath } : {}),
    })
    harnesses[row.harnessId] = { bin, bridge: opts.bridgeOverrides?.[row.harnessId] ?? false }
  }
  return harnesses
}

export const provisionAllPeers = (
  isolatedRoot: string, logPath: string,
  opts: { readonly bridgeOverrides?: Partial<Record<UatHarnessId, boolean | "same-provider">>; readonly slowReadyPath?: string; readonly resourceFixturePath?: string; readonly zeroModelsFor?: UatHarnessId; readonly persistState?: boolean } = {},
): Record<string, { readonly bin: string; readonly bridge: boolean | "same-provider" }> => {
  const harnesses: Record<string, { readonly bin: string; readonly bridge: boolean | "same-provider" }> = {}
  for (const row of UAT_PROVIDER_ROWS) {
    const statePath = opts.persistState === true ? join(isolatedRoot, `peer-state-${row.harnessId}.json`) : undefined
    const bin = writeUatPeerScript(isolatedRoot, {
      row, logPath,
      ...(statePath === undefined ? {} : { statePath }),
      ...(row.harnessId === "antigravity" && opts.slowReadyPath !== undefined ? { slowReadyPath: opts.slowReadyPath } : {}),
      ...(row.harnessId === "antigravity" && opts.resourceFixturePath !== undefined ? { resourceFixturePath: opts.resourceFixturePath } : {}),
      ...(opts.zeroModelsFor === row.harnessId ? { zeroModels: true } : {}),
    })
    harnesses[row.harnessId] = { bin, bridge: opts.bridgeOverrides?.[row.harnessId] ?? false }
  }
  return harnesses
}

export const withIsolatedHost = async (
  prefix: string,
  configure: (layout: UatIsolatedLayout, logPath: string) => readonly unknown[],
  run: (ctx: { readonly layout: UatIsolatedLayout; readonly server: UatHostServer; readonly logPath: string }) => Promise<void>,
): Promise<void> => {
  const layout = createIsolatedUatLayout(prefix)
  let server: UatHostServer | undefined
  try {
    const logPath = join(layout.isolatedRoot, "peers.jsonl")
    writeUatConfig(layout, configure(layout, logPath))
    server = await startUatOpenCodeServer({ workspaceDir: layout.workspaceDir, env: buildIsolatedUatEnv(layout, process.env) })
    await run({ layout, server, logPath })
  } finally {
    await server?.stop().catch(() => {})
    rmSync(layout.isolatedRoot, { recursive: true, force: true })
  }
}

export const promptCount = (logPath: string): number => readUatPeerLog(logPath).filter((e) => str(e, "event") === "session_prompt").length
export const peerEvent = (logPath: string, event: string, targetNonce: string): Record<string, unknown> | undefined =>
  readUatPeerLog(logPath).find((e) => str(e, "event") === event && str(e, "nonce") === targetNonce)
