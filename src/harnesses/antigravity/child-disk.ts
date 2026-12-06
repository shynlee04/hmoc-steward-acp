import { lstat, open, readdir, readFile, realpath } from "node:fs/promises"
import type { DetachedJson, DetachedSubagentTerminal } from "../../core/detached-subagent-watcher"
import { type CrossOsEnv, envVar, pathFor, resolveHome } from "../../cross-os-platform.mjs"

export const ANTIGRAVITY_NATIVE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const DATA_DIRS = ["antigravity-cli", "antigravity-acp"] as const
const MAX_JSON_BYTES = 1024 * 1024
export const MAX_TRANSCRIPT_CHUNK_BYTES = 512 * 1024
export const MAX_DETACHED_CHILDREN = 64
const MAX_CHILD_TOOL_OUTPUT_CHARS = 8_192
const CREATED_COMPLETED_PREFIX_RE = /^(?:(?:Created At|Completed At): [^\n]*\r?\n)+/
const BG_TASK_START_RE = /Tool is running as a background task with task id:\s*([^\s"'<>]+)/i
const BG_TASK_MSG_RE = /Task id\s+"?([^\s"']+)"?\s+(finished with result:|failed(?: with(?: error| result)?)?:|was cancel(?:l)?ed[^\n]*|cancel(?:l)?ed[^\n]*|stopped[^\n]*|killed[^\n]*)/i
const FORCE_CANCEL_NOTICE_RE = /(?:subagents?(?:\s+and\s+background\s+tasks?)?\s+(?:have\s+been\s+)?stopped|force\s+cancel(?:l)?ation)/i
const CHILD_ID_QUOTED_RE = /\bwith\s+id\s+"([^"]+)"/i
const CHILD_ERROR_TITLE_RE = /^error\b/i
const CHILD_ERROR_NOTICE_RE = /\b(?:encountered an error|failed to start|failed with|execution failed|agent executor error|stopped or failed|error from)\b/i

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined

const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined

export interface AntigravityInboxMessage {
  readonly id?: string
  readonly timestamp?: string
  readonly mtimeMs?: number
  readonly sender: string
  readonly content?: string
  readonly messageTitle?: string
  readonly sourceConversationId?: string
  readonly toolConversationId?: string
  readonly toolCallId?: string
  readonly toolCallName?: string
}

export type AntigravityInboxRead =
  | { readonly kind: "ok"; readonly messages: readonly AntigravityInboxMessage[] }
  | { readonly kind: "unsafe" }

export interface AntigravitySubagentRecord {
  readonly conversationId: string
  readonly state?: string
  readonly typeName?: string
  readonly role?: string
}

export interface AntigravitySwarmMember {
  readonly name: string
  readonly role: string
  readonly killed: boolean
  readonly stopped: boolean
  readonly parked: boolean
}

export type AntigravityManagedPathStatus =
  | { readonly kind: "ok"; readonly path: string; readonly size: number; readonly mtimeMs: number }
  | { readonly kind: "missing" }
  | { readonly kind: "unsafe" }

export interface AntigravityTranscriptChunk {
  readonly nextOffset: number
  readonly lines: readonly string[]
  readonly hasMore: boolean
  readonly skippingOversizedLine: boolean
  readonly reset?: boolean
}

const isSafeSegment = (segment: string): boolean =>
  segment !== "" && segment !== "." && segment !== ".." && !segment.includes("/") && !segment.includes("\\") && !segment.includes("\0")

const isInsideRoot = (rootReal: string, candidateReal: string, platform: string): boolean => {
  const path = pathFor(platform)
  const rel = path.relative(rootReal, candidateReal)
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`))
}

const errorCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined

export const antigravityManagedPathStatus = async (
  rootReal: string,
  segments: readonly string[],
  kind: "file" | "directory",
  platform: string,
): Promise<AntigravityManagedPathStatus> => {
  const path = pathFor(platform)
  let current = rootReal
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!
    if (!isSafeSegment(segment)) return { kind: "unsafe" }
    current = path.join(current, segment)
    let info: Awaited<ReturnType<typeof lstat>>
    try {
      info = await lstat(current)
    } catch (error) {
      const code = errorCode(error)
      return code === "ENOENT" || code === "ENOTDIR" ? { kind: "missing" } : { kind: "unsafe" }
    }
    if (info.isSymbolicLink()) return { kind: "unsafe" }
    if (i === segments.length - 1) {
      if (kind === "file" && !info.isFile()) return { kind: "unsafe" }
      if (kind === "directory" && !info.isDirectory()) return { kind: "unsafe" }
      const resolved = await realpath(current).catch(() => undefined)
      if (resolved === undefined || !isInsideRoot(rootReal, resolved, platform)) return { kind: "unsafe" }
      return { kind: "ok", path: resolved, size: info.size, mtimeMs: info.mtimeMs }
    }
    if (!info.isDirectory()) return { kind: "unsafe" }
  }
  return { kind: "unsafe" }
}

export const antigravityManagedPath = async (
  rootReal: string,
  segments: readonly string[],
  kind: "file" | "directory",
  platform: string,
): Promise<{ readonly path: string; readonly size: number } | undefined> => {
  const status = await antigravityManagedPathStatus(rootReal, segments, kind, platform)
  return status.kind === "ok" ? { path: status.path, size: status.size } : undefined
}

const safeDataDirSegment = (raw: string | undefined): string | undefined => {
  const trimmed = raw?.trim()
  if (trimmed === undefined || trimmed === "" || trimmed === "." || trimmed === "..") return undefined
  if (trimmed.includes("/") || trimmed.includes("\\") || /[\0\p{Cc}]/u.test(trimmed)) return undefined
  return trimmed
}

const resolveCandidateDataDirs = (env: CrossOsEnv, argv?: readonly string[]): readonly string[] => {
  const candidates: string[] = []
  const add = (raw: string | undefined): void => {
    const safe = safeDataDirSegment(raw)
    if (safe !== undefined && !candidates.includes(safe)) candidates.push(safe)
  }
  add(envVar(env.env, "AGY_APP_DATA_DIR"))
  add(envVar(env.env, "AGY_CLI_DIR_NAME"))
  if (argv !== undefined) {
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i]!
      for (const flag of ["--app-data-dir", "--cli_dir_name"]) {
        if (arg === flag) add(argv[i + 1])
        else if (arg.startsWith(`${flag}=`)) add(arg.slice(flag.length + 1))
      }
    }
  }
  for (const fallback of DATA_DIRS) add(fallback)
  return candidates
}

export const resolveAntigravityDataRoot = async (
  rootSessionId: string,
  env: CrossOsEnv,
  geminiHomeOverride?: string,
  argv?: readonly string[],
): Promise<string | undefined> => {
  if (!ANTIGRAVITY_NATIVE_ID_RE.test(rootSessionId)) return undefined
  const explicitOverride =
    geminiHomeOverride !== undefined && geminiHomeOverride.trim() !== "" ? geminiHomeOverride.trim() : undefined
  const override = explicitOverride ?? envVar(env.env, "GEMINI_HOME")
  const home = resolveHome(env)
  const geminiRoot =
    override !== undefined && override.trim() !== ""
      ? override.trim()
      : home === undefined
        ? undefined
        : pathFor(env.platform).join(home, ".gemini")
  if (geminiRoot === undefined) return undefined
  const path = pathFor(env.platform)
  for (const dirName of resolveCandidateDataDirs(env, argv)) {
    const rootReal = await realpath(path.join(geminiRoot, dirName)).catch(() => undefined)
    if (rootReal === undefined) continue
    const sessionDir = await antigravityManagedPath(rootReal, ["brain", rootSessionId], "directory", env.platform)
    if (sessionDir !== undefined) return rootReal
  }
  return undefined
}

const toDetachedJson = (value: unknown): DetachedJson | undefined => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (Array.isArray(value)) {
    const items: DetachedJson[] = []
    for (const item of value) {
      const converted = toDetachedJson(item)
      if (converted !== undefined) items.push(converted)
    }
    return items
  }
  const rec = asRecord(value)
  if (rec === undefined) return undefined
  const out: { [key: string]: DetachedJson } = {}
  for (const [k, v] of Object.entries(rec)) {
    const converted = toDetachedJson(v)
    if (converted !== undefined) out[k] = converted
  }
  return out
}

const TRUNCATED_SUFFIX_RE = /\n<truncated \d+ bytes>$/

const decodeTruncatedJsonStringArg = (raw: string): string => {
  if (!raw.startsWith("\"")) return raw
  const match = TRUNCATED_SUFFIX_RE.exec(raw)
  if (match === null) return raw
  const body = raw.slice(1, match.index)
  // Strip any incomplete trailing backslash escape sequence before parsing as JSON string.
  const safeBody = body.replace(/\\(?:u[0-9a-fA-F]{0,3}|.?)?$/, "")
  try {
    const unescaped: unknown = JSON.parse(`"${safeBody}"`)
    if (typeof unescaped === "string") return `${unescaped}${match[0]}`
  } catch {
    // Fall back to lightweight unescape of common JSON escapes on the prefix.
    const fallback = safeBody
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, "\"")
      .replace(/\\\\/g, "\\")
    return `${fallback}${match[0]}`
  }
  return raw
}

export const decodeAntigravityTranscriptArgs = (raw: unknown): Readonly<Record<string, DetachedJson>> => {
  const rec = asRecord(raw)
  if (rec === undefined) return {}
  const out: Record<string, DetachedJson> = {}
  for (const [key, value] of Object.entries(rec)) {
    if (typeof value === "string") {
      try {
        const converted = toDetachedJson(JSON.parse(value))
        out[key] = converted !== undefined ? converted : value
      } catch {
        out[key] = decodeTruncatedJsonStringArg(value)
      }
      continue
    }
    const converted = toDetachedJson(value)
    if (converted !== undefined) out[key] = converted
  }
  return out
}

export const cleanChildToolOutput = (text: string): string => {
  const stripped = text.replace(CREATED_COMPLETED_PREFIX_RE, "").trim()
  return stripped.length <= MAX_CHILD_TOOL_OUTPUT_CHARS
    ? stripped
    : `${stripped.slice(0, MAX_CHILD_TOOL_OUTPUT_CHARS)}\n... (truncated)`
}

const parseJsonObject = (raw: string): Record<string, unknown> | undefined => {
  try {
    return asRecord(JSON.parse(raw))
  } catch {
    return undefined
  }
}

export const readAntigravityInbox = async (
  rootReal: string,
  conversationId: string,
  platform: string,
): Promise<AntigravityInboxRead> => {
  if (!ANTIGRAVITY_NATIVE_ID_RE.test(conversationId)) return { kind: "unsafe" }
  const dirSegments = ["brain", conversationId, ".system_generated", "messages"] as const
  const dir = await antigravityManagedPathStatus(rootReal, dirSegments, "directory", platform)
  if (dir.kind === "missing") return { kind: "ok", messages: [] }
  if (dir.kind === "unsafe") return { kind: "unsafe" }
  const names = await readdir(dir.path).catch(() => undefined)
  if (names === undefined) return { kind: "unsafe" }
  const jsonFiles = names.filter((name) => name.endsWith(".json") && name !== "read.json").sort()
  const messages: AntigravityInboxMessage[] = []
  for (const name of jsonFiles) {
    const file = await antigravityManagedPathStatus(rootReal, [...dirSegments, name], "file", platform)
    if (file.kind === "unsafe") return { kind: "unsafe" }
    if (file.kind === "missing" || file.size > MAX_JSON_BYTES) continue
    const raw = await readFile(file.path, "utf8").catch(() => undefined)
    if (raw === undefined) continue
    const rec = parseJsonObject(raw)
    const sender = asString(rec?.sender)
    if (rec === undefined || sender === undefined || sender === "") continue
    const sourceMeta = asRecord(rec.sourceMetadata)
    const renderDetails = asRecord(rec.renderDetails)
    const messageTitle = asString(renderDetails?.messageTitle)
    const tool = asRecord(sourceMeta?.tool)
    const toolCall = asRecord(tool?.toolCall)
    const timestamp = asString(rec.timestamp) ?? asString(rec.createdAt)
    messages.push({
      id: asString(rec.id) ?? name,
      ...(timestamp === undefined ? {} : { timestamp }),
      mtimeMs: file.mtimeMs,
      sender,
      ...(asString(rec.content) === undefined ? {} : { content: asString(rec.content) }),
      ...(messageTitle === undefined ? {} : { messageTitle }),
      ...(asString(sourceMeta?.conversationId) === undefined ? {} : { sourceConversationId: asString(sourceMeta?.conversationId) }),
      ...(asString(tool?.conversationId) === undefined ? {} : { toolConversationId: asString(tool?.conversationId) }),
      ...(asString(toolCall?.id) === undefined ? {} : { toolCallId: asString(toolCall?.id) }),
      ...(asString(toolCall?.name) === undefined ? {} : { toolCallName: asString(toolCall?.name) }),
    })
  }
  const sortKey = (m: AntigravityInboxMessage): number => {
    const ts = m.timestamp === undefined ? Number.NaN : Date.parse(m.timestamp)
    return Number.isFinite(ts) ? ts : (m.mtimeMs ?? 0)
  }
  messages.sort((a, b) => sortKey(a) - sortKey(b) || (a.id ?? "").localeCompare(b.id ?? ""))
  return { kind: "ok", messages }
}

export const readAntigravitySubagentRecord = async (
  rootReal: string,
  rootSessionId: string,
  childId: string,
  platform: string,
): Promise<AntigravitySubagentRecord | undefined> => {
  const file = await antigravityManagedPath(
    rootReal,
    ["brain", rootSessionId, ".system_generated", "subagents", `${childId}.json`],
    "file",
    platform,
  )
  if (file === undefined || file.size > MAX_JSON_BYTES) return undefined
  const raw = await readFile(file.path, "utf8").catch(() => undefined)
  const rec = raw === undefined ? undefined : parseJsonObject(raw)
  if (rec === undefined) return undefined
  const convId = asString(rec.conversationId) ?? childId
  if (convId !== childId) return undefined
  const desc = asRecord(rec.subagentDescriptor)
  return {
    conversationId: convId,
    ...(asString(rec.state) === undefined ? {} : { state: asString(rec.state) }),
    ...(asString(desc?.typeName) === undefined ? {} : { typeName: asString(desc?.typeName) }),
    ...(asString(desc?.role) === undefined ? {} : { role: asString(desc?.role) }),
  }
}

export const readAntigravitySwarmMembers = async (
  rootReal: string,
  rootSessionId: string,
  platform: string,
): Promise<ReadonlyMap<string, AntigravitySwarmMember>> => {
  const out = new Map<string, AntigravitySwarmMember>()
  const file = await antigravityManagedPath(
    rootReal,
    ["brain", rootSessionId, ".system_generated", "swarm", "members.json"],
    "file",
    platform,
  )
  if (file === undefined || file.size > MAX_JSON_BYTES) return out
  const raw = await readFile(file.path, "utf8").catch(() => undefined)
  const members = raw === undefined ? undefined : asRecord(parseJsonObject(raw)?.members)
  if (members === undefined) return out
  for (const [name, value] of Object.entries(members)) {
    const rec = asRecord(value)
    const convId = asString(rec?.conversation_id)
    if (convId === undefined || !ANTIGRAVITY_NATIVE_ID_RE.test(convId)) continue
    const role = asString(rec?.role) ?? "worker"
    if (role === "coordinator") continue
    const desired = asString(rec?.desired_state)
    const phase = asString(rec?.phase)
    const wake = asString(rec?.wake_mode)
    out.set(convId, {
      name,
      role,
      killed: rec?.killed === true || desired === "KILLED" || phase === "KILLED",
      stopped: desired === "STOPPED" || phase === "STOPPED",
      parked: wake === "mentions" || wake === "anything",
    })
  }
  return out
}

export const readAntigravityTranscriptChunk = async (
  rootReal: string,
  childId: string,
  byteOffset: number,
  flushPartial: boolean,
  skippingOversizedLine: boolean,
  platform: string,
): Promise<AntigravityTranscriptChunk | undefined> => {
  const file = await antigravityManagedPath(
    rootReal,
    ["brain", childId, ".system_generated", "logs", "transcript.jsonl"],
    "file",
    platform,
  )
  if (file === undefined || file.size === 0) return undefined
  const reset = file.size < byteOffset
  const offset = reset ? 0 : byteOffset
  let skipping = reset ? false : skippingOversizedLine
  if (file.size === offset) return { nextOffset: offset, lines: [], hasMore: false, skippingOversizedLine: skipping, ...(reset ? { reset: true } : {}) }
  const toRead = Math.min(file.size - offset, MAX_TRANSCRIPT_CHUNK_BYTES)
  const handle = await open(file.path, "r").catch(() => undefined)
  if (handle === undefined) return undefined
  const buf = Buffer.alloc(toRead)
  let bytesRead = 0
  try {
    const res = await handle.read(buf, 0, toRead, offset)
    bytesRead = res.bytesRead
  } finally {
    await handle.close().catch(() => {})
  }
  if (bytesRead === 0) return { nextOffset: offset, lines: [], hasMore: false, skippingOversizedLine: skipping, ...(reset ? { reset: true } : {}) }
  let slice = buf.subarray(0, bytesRead)
  let baseOffset = offset
  const eof = offset + bytesRead >= file.size
  const resetFlag = reset ? { reset: true as const } : {}
  if (skipping) {
    const firstNl = slice.indexOf(0x0a)
    if (firstNl === -1) {
      return { nextOffset: offset + bytesRead, lines: [], hasMore: !eof, skippingOversizedLine: true, ...resetFlag }
    }
    baseOffset += firstNl + 1
    slice = slice.subarray(firstNl + 1)
    skipping = false
  }
  if (slice.length === 0) {
    return { nextOffset: baseOffset, lines: [], hasMore: baseOffset < file.size, skippingOversizedLine: false, ...resetFlag }
  }
  const lastNl = slice.lastIndexOf(0x0a)
  if (lastNl >= 0) {
    const nextOffset = baseOffset + lastNl + 1
    const lines = slice.subarray(0, lastNl + 1).toString("utf8").split("\n")
    return { nextOffset, lines, hasMore: nextOffset < file.size, skippingOversizedLine: false, ...resetFlag }
  }
  if (flushPartial && eof) {
    return { nextOffset: baseOffset + slice.length, lines: [slice.toString("utf8")], hasMore: false, skippingOversizedLine: false, ...resetFlag }
  }
  // A single JSONL line longer than the chunk ceiling is skipped rather than deadlocking the tailer.
  if (!eof && slice.length === MAX_TRANSCRIPT_CHUNK_BYTES) {
    return { nextOffset: baseOffset + slice.length, lines: [], hasMore: true, skippingOversizedLine: true, ...resetFlag }
  }
  return { nextOffset: baseOffset, lines: [], hasMore: baseOffset > offset && baseOffset < file.size, skippingOversizedLine: false, ...resetFlag }
}

export const isAntigravityDetachedLaunch = (message: AntigravityInboxMessage, rootSessionId: string): boolean =>
  message.sender === rootSessionId &&
  (message.toolConversationId === undefined || message.toolConversationId === rootSessionId) &&
  message.toolCallId !== undefined &&
  (message.toolCallName === "invoke_subagent" || message.toolCallName === "swarm" || message.toolCallName === "run_workflow")

export const antigravityTerminalFromRecord = (state: string | undefined): DetachedSubagentTerminal | undefined => {
  if (state === undefined) return undefined
  const upper = state.trim().toUpperCase()
  if (upper.includes("KILLED") || upper.includes("CANCEL")) return "cancelled"
  if (upper.includes("FAILED") || upper.includes("ERROR")) return "error"
  if (upper.includes("COMPLETED") || upper.includes("DONE") || upper.includes("FINISHED")) return "completed"
  return undefined
}

export const parseAntigravityBackgroundTaskStart = (content: string): string | undefined => {
  const match = BG_TASK_START_RE.exec(content)
  return match?.[1]?.trim() || undefined
}

export const parseAntigravityBackgroundTaskMessage = (
  content: string,
): { readonly taskId: string; readonly status: "completed" | "failed" | "cancelled"; readonly output: string } | undefined => {
  const match = BG_TASK_MSG_RE.exec(content)
  if (match === null) return undefined
  const taskId = match[1]?.trim()
  const verb = (match[2] ?? "").toLowerCase()
  if (taskId === undefined || taskId === "") return undefined
  const status: "completed" | "failed" | "cancelled" =
    verb.includes("cancel") || verb.includes("stop") || verb.includes("kill")
      ? "cancelled"
      : verb.includes("fail")
        ? "failed"
        : "completed"
  const tail = content.slice(match.index + match[0].length)
  return { taskId, status, output: cleanChildToolOutput(tail !== "" ? tail : match[0]) }
}

export const isAntigravityForceCancelNotice = (message: AntigravityInboxMessage): boolean =>
  message.sender === "system" &&
  message.sourceConversationId === undefined &&
  FORCE_CANCEL_NOTICE_RE.test(message.content ?? "")

export const matchAntigravityChildSystemNotice = (
  message: AntigravityInboxMessage,
  childId: string,
): { readonly state: "completed" | "error"; readonly content: string } | undefined => {
  if (message.sender !== "system") return undefined
  const content = (message.content ?? "").trim()
  const matchedBySource = message.sourceConversationId === childId
  const matchedByIdText = message.sourceConversationId === undefined && CHILD_ID_QUOTED_RE.exec(content)?.[1] === childId
  if (!matchedBySource && !matchedByIdText) return undefined
  const title = (message.messageTitle ?? "").trim()
  if (CHILD_ERROR_TITLE_RE.test(title) || CHILD_ERROR_NOTICE_RE.test(content)) return { state: "error", content }
  return matchedBySource ? { state: "completed", content } : undefined
}
