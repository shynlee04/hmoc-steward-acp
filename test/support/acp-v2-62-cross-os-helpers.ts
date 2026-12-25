import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { HarnessOwnedPolicyEvidence } from "../../src/core/permission-policy"
import type { PlatformIo } from "../../src/cross-os-platform"
import type { BundleQualificationVerifier, RouteQualificationEnv } from "../../src/core/qualification-receipt"
import { prepareProfileEngine, type EngineFsTakeoverEvidence } from "../../src/engine-launch"
import { claudeAcpProfile, type HarnessProfile } from "../../src/harness-profile"
import { NATIVE_CONSUMED_KEY, consumedStamp } from "../../src/opencode/native-inputs"
import { canonicalSessionOpenerFor, createNativeDelegationDriver } from "../../src/opencode/plugin"
import {
  NATIVE_DELEGATION_FORK_HEADER,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativePermissionBridge,
  type NativeRoleScope,
} from "../../src/opencode/provider-adapter"
import { verifiedChildParentage } from "./parentage"
import { isRecord } from "./acp-v2-62-pool-helpers"

const INSTALLER_BIN = fileURLToPath(new URL("../../bin/hmoc-steward-acp.mjs", import.meta.url))
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url))

export const makeInstallerSandbox = (label: string, trackedDirs: string[]) => {
  const root = mkdtempSync(join(tmpdir(), `t62b-${label}-`))
  trackedDirs.push(root)
  const bin = join(root, "bin")
  const home = join(root, "home")
  const xdgConfig = join(root, "xdg-config")
  const xdgData = join(root, "xdg-data")
  const project = join(root, "project")
  for (const dir of [bin, home, xdgConfig, xdgData, project]) mkdirSync(dir, { recursive: true })
  const writeExe = (dir: string, name: string, body = "#!/bin/sh\nexit 0\n"): string => {
    const target = join(dir, name)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, body, { mode: 0o755 })
    chmodSync(target, 0o755)
    return target
  }
  const runInstaller = (
    args: readonly string[],
    extraEnv: Readonly<Record<string, string | undefined>> = {},
    options?: { readonly platformOverride?: string },
  ) => {
    const env: Record<string, string | undefined> = {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: home,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
      ...extraEnv,
    }
    if (options?.platformOverride !== undefined) {
      const runner = join(root, `run-${options.platformOverride}.mjs`)
      writeFileSync(
        runner,
        `Object.defineProperty(process, "platform", { value: ${JSON.stringify(options.platformOverride)}, configurable: true });\nawait import(${JSON.stringify(pathToFileURL(INSTALLER_BIN).href)});\n`,
        "utf8",
      )
      const r = spawnSync(process.execPath, [runner, ...args], { env, encoding: "utf8" })
      return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" }
    }
    const r = spawnSync(process.execPath, [INSTALLER_BIN, ...args], { env, encoding: "utf8" })
    return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" }
  }
  return { root, bin, home, xdgConfig, xdgData, project, writeExe, runInstaller }
}

export const writeForkCapableAcpBin = (
  targetPath: string,
  opts: {
    readonly agentVersion?: string | null
    readonly wireLog: string
    readonly salt?: string
    readonly agentName?: string
    readonly loadSession?: boolean
    readonly fork?: boolean
    readonly availableModes?: readonly string[]
    readonly initialMode?: string
    readonly rejectSetMode?: boolean
  },
): void => {
  mkdirSync(dirname(targetPath), { recursive: true })
  const agentInfo: Record<string, string> = { name: opts.agentName ?? "agy" }
  if (typeof opts.agentVersion === "string") agentInfo["version"] = opts.agentVersion
  const modes = (opts.availableModes ?? ["default", "plan"]).map((id) => ({ id, name: id }))
  const initialMode = opts.initialMode ?? modes[0]?.id ?? "default"
  const agentCapabilities: Record<string, unknown> = {
    loadSession: opts.loadSession !== false,
    ...(opts.fork === false ? {} : { sessionCapabilities: { fork: {} } }),
  }
  const versionEcho = typeof opts.agentVersion === "string" ? opts.agentVersion : "none"
  const code = [
    `#!${process.execPath}`,
    `// salt: ${opts.salt ?? versionEcho}`,
    `import { appendFileSync } from "node:fs"`,
    `import { createInterface } from "node:readline"`,
    `const log = (entry) => appendFileSync(${JSON.stringify(opts.wireLog)}, JSON.stringify(entry) + "\\n")`,
    `const send = (msg) => { log({ direction: "out", msg }); process.stdout.write(JSON.stringify(msg) + "\\n") }`,
    `const modes = ${JSON.stringify(modes)}`,
    `let currentModeId = ${JSON.stringify(initialMode)}`,
    `let seq = 0`,
    `const rl = createInterface({ input: process.stdin })`,
    `rl.on("line", (line) => {`,
    `  if (!line.trim()) return`,
    `  const msg = JSON.parse(line)`,
    `  log({ direction: "in", msg })`,
    `  if (msg.method === "initialize") {`,
    `    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: ${JSON.stringify(agentCapabilities)}, agentInfo: ${JSON.stringify(agentInfo)} } })`,
    `    return`,
    `  }`,
    `  if (msg.method === "session/new") {`,
    `    const sessionId = "fses_" + process.pid + "_" + (++seq)`,
    `    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId, modes: { currentModeId, availableModes: modes }, configOptions: [] } })`,
    `    return`,
    `  }`,
    `  if (msg.method === "session/fork") {`,
    `    const sessionId = String(msg.params?.sessionId ?? "src") + "_fork_" + (++seq)`,
    `    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId, modes: { currentModeId, availableModes: modes }, configOptions: [] } })`,
    `    return`,
    `  }`,
    `  if (msg.method === "session/load") {`,
    `    send({ jsonrpc: "2.0", id: msg.id, result: { modes: { currentModeId, availableModes: modes }, configOptions: [] } })`,
    `    return`,
    `  }`,
    `  if (msg.method === "session/set_mode") {`,
    `    if (${JSON.stringify(opts.rejectSetMode === true)}) {`,
    `      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "mode transition rejected by peer" } })`,
    `      return`,
    `    }`,
    `    if (typeof msg.params?.modeId === "string") currentModeId = msg.params.modeId`,
    `    send({ jsonrpc: "2.0", id: msg.id, result: {} })`,
    `    return`,
    `  }`,
    `  if (msg.method === "session/prompt") {`,
    `    const sid = msg.params?.sessionId`,
    `    const text = Array.isArray(msg.params?.prompt) ? msg.params.prompt.map((b) => b.text ?? "").join("") : ""`,
    `    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo:" + ${JSON.stringify(versionEcho)} + ":" + text.slice(-40) } } } })`,
    `    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })`,
    `    return`,
    `  }`,
    `  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} })`,
    `})`,
    "",
  ].join("\n")
  writeFileSync(targetPath, code, { mode: 0o755 })
  chmodSync(targetPath, 0o755)
}

export const readWireMessages = (wireLog: string): Record<string, unknown>[] => {
  if (!existsSync(wireLog)) return []
  return readFileSync(wireLog, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      try {
        const parsed: unknown = JSON.parse(line)
        if (!isRecord(parsed) || parsed["direction"] !== "in") return []
        const msg = parsed["msg"]
        return isRecord(msg) ? [msg] : []
      } catch {
        return []
      }
    })
}

export const readWireMethods = (wireLog: string): string[] =>
  readWireMessages(wireLog).flatMap((msg) => (typeof msg["method"] === "string" ? [msg["method"]] : []))

export const makeMemoryStore = (): NativeDelegationStore & { readonly map: Map<string, unknown> } => {
  const map = new Map<string, unknown>()
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value)
    },
    remove: async (key) => {
      map.delete(key)
    },
  }
}

export const collectStreamParts = async (
  stream: ReadableStream<LanguageModelV3StreamPart>,
): Promise<{ readonly text: string; readonly errorText: string }> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  const text = parts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : [])).join("")
  const errorText = parts
    .flatMap((p) => (p.type === "error" ? [p.error instanceof Error ? p.error.message : String(p.error)] : []))
    .join("\n")
  return { text, errorText }
}

export const makeUserMsg = (text: string): LanguageModelV3Message => ({
  role: "user",
  content: [{ type: "text", text }],
})

export const makeDriverHeaders = (
  sessionID: string,
  parentID: string,
  forkParentID?: string,
): Record<string, string> => ({
  "x-opencode-session-id": sessionID,
  "x-opencode-parent-session-id": parentID,
  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
  ...(forkParentID === undefined ? {} : { [NATIVE_DELEGATION_FORK_HEADER]: forkParentID }),
})

export const makeVerifiedCall = (input: {
  readonly provider: string
  readonly sessionID: string
  readonly parentID: string
  readonly forkParentID?: string
  readonly agent?: string
  readonly rows: readonly { readonly id: string; readonly kind: "user" | "other"; readonly text: string }[]
  readonly history: readonly { readonly id: string; readonly kind: "user" | "assistant" | "host-context"; readonly text: string }[]
  readonly prompt: readonly LanguageModelV3Message[]
}): LanguageModelV3CallOptions => {
  const stamp = consumedStamp({
    rows: input.rows,
    evidence: "verified",
    role: { agent: input.agent ?? "build", system: "", updates: [] },
    history: input.history,
  })
  return {
    prompt: [...input.prompt],
    headers: makeDriverHeaders(input.sessionID, input.parentID, input.forkParentID),
    providerOptions: {
      [input.provider]: {
        [NATIVE_CONSUMED_KEY]: JSON.parse(JSON.stringify(stamp)),
      },
    },
  }
}

export const makeCellarTurnCalls = (
  provider: string,
  sid: string,
  parentID: string,
  reply1: string,
  agent = "build",
) => ({
  turn1: makeVerifiedCall({
    provider,
    sessionID: sid,
    parentID,
    agent,
    rows: [{ id: "msg_u1", kind: "user", text: "turn 1" }],
    history: [{ id: "msg_u1", kind: "user", text: "turn 1" }],
    prompt: [makeUserMsg("turn 1")],
  }),
  cont: makeVerifiedCall({
    provider,
    sessionID: sid,
    parentID,
    agent,
    rows: [
      { id: "msg_u1", kind: "user", text: "turn 1" },
      { id: "msg_a1", kind: "other", text: reply1 },
      { id: "msg_u2", kind: "user", text: "turn 2 cellar" },
    ],
    history: [
      { id: "msg_u1", kind: "user", text: "turn 1" },
      { id: "msg_a1", kind: "assistant", text: reply1 },
      { id: "msg_u2", kind: "user", text: "turn 2 cellar" },
    ],
    prompt: [makeUserMsg("turn 1"), { role: "assistant" as const, content: [{ type: "text" as const, text: reply1 }] }, makeUserMsg("turn 2 cellar")],
  }),
  fork: (forkSessionID: string, forkAgent = agent) => {
    const forkNotice = `<fork-notice>\nForked from ${sid}\n</fork-notice>`
    return makeVerifiedCall({
      provider,
      sessionID: forkSessionID,
      parentID,
      forkParentID: sid,
      agent: forkAgent,
      rows: [
        { id: "msg_u1", kind: "user", text: "turn 1" },
        { id: "msg_a1", kind: "other", text: reply1 },
        { id: `msg_fork_${forkSessionID}`, kind: "other", text: forkNotice },
        { id: "msg_u2", kind: "user", text: "fork branch work" },
      ],
      history: [
        { id: "msg_u1", kind: "user", text: "turn 1" },
        { id: "msg_a1", kind: "assistant", text: reply1 },
        { id: `msg_fork_${forkSessionID}`, kind: "user", text: forkNotice },
        { id: "msg_u2", kind: "user", text: "fork branch work" },
      ],
      prompt: [
        makeUserMsg("turn 1"),
        { role: "assistant" as const, content: [{ type: "text" as const, text: reply1 }] },
        makeUserMsg(forkNotice),
        makeUserMsg("fork branch work"),
      ],
    })
  },
})

export const makePlanScope = (homePath: string): NativeRoleScope => ({
  kind: "resolved",
  agent: "plan",
  rules: [
    { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
    { action: "question", resource: "*", effect: "allow", provenance: "role-or-operator" },
    { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" },
    { action: "edit", resource: join(homePath, ".opencode", "plan", "*"), effect: "allow", provenance: "role-or-operator" },
  ],
  complete: true,
})

export const makeAllowPermissionBridge = (): NativePermissionBridge => ({
  ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
})

export const makeTestDriver = (
  opts: {
    readonly profile: HarnessProfile
    readonly cwd: string
    readonly storage: NativeDelegationStore
    readonly bin: string
    readonly parentID: string
    readonly scope?: NativeRoleScope
    readonly fsTakeoverEvidence?: EngineFsTakeoverEvidence | (() => EngineFsTakeoverEvidence | undefined)
    readonly qualificationVerifier?: BundleQualificationVerifier
    readonly qualificationEnv?: RouteQualificationEnv
    readonly harnessPolicyEvidence?: HarnessOwnedPolicyEvidence
    readonly permissionBridge?: NativePermissionBridge
    readonly assertPermission?: () => Promise<void>
    readonly bridgeJournal?: (entry: Record<string, unknown>) => void
  },
  cleanups: Array<() => void | Promise<void>>,
): NativeDelegationDriver => {
  const prepareEngine = prepareProfileEngine(opts.profile, opts.bin, { PATH: process.env["PATH"] ?? "" })
  const openSession = canonicalSessionOpenerFor(opts.profile.id, prepareEngine)
  const roleScope: NativeRoleScope = opts.scope ?? {
    kind: "resolved",
    agent: opts.profile.internalAgent,
    rules: [{ action: "*", resource: "*", effect: "allow" }],
  }
  const driver = createNativeDelegationDriver({
    profile: opts.profile,
    cwd: opts.cwd,
    storage: opts.storage,
    prepareEngine,
    ...(openSession === undefined ? {} : { openSession }),
    spawnEngine: (input) => prepareEngine(input).spawn(),
    ...(opts.fsTakeoverEvidence === undefined ? {} : { fsTakeoverEvidence: opts.fsTakeoverEvidence }),
    ...(opts.qualificationVerifier === undefined ? {} : { qualificationVerifier: opts.qualificationVerifier }),
    ...(opts.qualificationEnv === undefined ? {} : { qualificationEnv: opts.qualificationEnv }),
    ...(opts.harnessPolicyEvidence === undefined ? {} : { harnessPolicyEvidence: opts.harnessPolicyEvidence }),
    ...(opts.permissionBridge === undefined ? {} : { permissionBridge: opts.permissionBridge }),
    ...(opts.assertPermission === undefined ? {} : { assertPermission: opts.assertPermission }),
    ...(opts.bridgeJournal === undefined ? {} : { bridgeJournal: opts.bridgeJournal }),
    roleScope: async () => roleScope,
    sessionParentage: verifiedChildParentage(opts.parentID),
  })
  cleanups.push(() => driver.close())
  return driver
}

export const MZ_PE_BYTES = new Uint8Array([0x4d, 0x5a, 0x90, 0x00])

export const makeVirtualFsIo = (input: {
  readonly files: Readonly<Record<string, string | Uint8Array>>
  readonly symlinks?: Readonly<Record<string, string>>
  readonly junctions?: Readonly<Record<string, string>>
  readonly caseInsensitive?: boolean
}): PlatformIo => {
  const norm = (value: string): string => {
    const unified = value.replaceAll("\\", "/").replace(/\/+$/, "")
    return input.caseInsensitive === true ? unified.toLowerCase() : unified
  }
  const toBytes = (body: string | Uint8Array): Uint8Array =>
    typeof body === "string" ? new TextEncoder().encode(body) : body
  const fileMap = new Map<string, Uint8Array>()
  const canonicalKeyMap = new Map<string, string>()
  for (const [key, content] of Object.entries(input.files)) {
    const k = norm(key)
    fileMap.set(k, toBytes(content))
    canonicalKeyMap.set(k, key)
  }
  const linkMap = new Map<string, string>()
  for (const [key, target] of Object.entries(input.symlinks ?? {})) linkMap.set(norm(key), target)
  const junctionEntries = Object.entries(input.junctions ?? {}).map(([from, to]) => ({
    fromNorm: norm(from),
    toRaw: to.replace(/[\\/]+$/, ""),
  }))

  const applyJunction = (raw: string): string | undefined => {
    const rawNorm = norm(raw)
    for (const j of junctionEntries) {
      if (rawNorm === j.fromNorm) return j.toRaw
      if (rawNorm.startsWith(`${j.fromNorm}/`)) {
        const sep = j.toRaw.includes("\\") ? "\\" : "/"
        const suffix = raw.replaceAll("\\", "/").slice(j.fromNorm.length + 1)
        return `${j.toRaw}${sep}${sep === "\\" ? suffix.replaceAll("/", "\\") : suffix}`
      }
    }
    return undefined
  }

  const resolveVirtual = (raw: string): string => {
    let current = raw
    for (let hop = 0; hop < 8; hop += 1) {
      const nextLink = linkMap.get(norm(current))
      if (nextLink !== undefined) {
        current = nextLink
        continue
      }
      const nextJunction = applyJunction(current)
      if (nextJunction !== undefined) {
        current = nextJunction
        continue
      }
      break
    }
    const canonical = canonicalKeyMap.get(norm(current))
    if (canonical === undefined) {
      throw Object.assign(new Error(`ENOENT: ${raw}`), { code: "ENOENT" })
    }
    return canonical
  }

  const fileStat = {
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
    isFIFO: () => false,
    isSocket: () => false,
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    mode: 0o100755,
  }

  return {
    realpath: (filePath) => resolveVirtual(filePath),
    readFile: (filePath) => {
      const resolved = resolveVirtual(filePath)
      const body = fileMap.get(norm(resolved))
      if (body === undefined) throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: "ENOENT" })
      return body
    },
    stat: (filePath) => {
      resolveVirtual(filePath)
      return fileStat
    },
    lstat: (filePath) => {
      if (linkMap.has(norm(filePath))) {
        return { ...fileStat, isFile: () => false, isSymbolicLink: () => true }
      }
      resolveVirtual(filePath)
      return fileStat
    },
    access: () => {},
    readHead: (filePath, bytes) => {
      const resolved = resolveVirtual(filePath)
      const body = fileMap.get(norm(resolved)) ?? new Uint8Array()
      return body.subarray(0, bytes)
    },
    statNs: () => {
      throw Object.assign(new Error("ENOENT: virtual statNs"), { code: "ENOENT" })
    },
  }
}

export const MANAGED_CELLAR_UPGRADE_CASES = [
  {
    label: "homebrew-arm64",
    platform: "darwin",
    manager: "homebrew-cellar",
    wrapper: "/opt/homebrew/bin/agy",
    prev: "/opt/homebrew/Cellar/agy/1.5.24/bin/agy",
    next: "/opt/homebrew/Cellar/agy/1.5.25/bin/agy",
    v1: "1.5.24",
    v2: "1.5.25",
  },
  {
    label: "homebrew-x64",
    platform: "darwin",
    manager: "homebrew-cellar",
    wrapper: "/usr/local/bin/agy",
    prev: "/usr/local/Cellar/agy/1.5.24/bin/agy",
    next: "/usr/local/Cellar/agy/1.5.25/bin/agy",
    v1: "1.5.24",
    v2: "1.5.25",
  },
  {
    label: "devin-versions",
    platform: "linux",
    manager: "devin-versions",
    wrapper: "/home/u/.local/bin/devin",
    prev: "/home/u/.local/share/devin/cli/_versions/3000.17.27/bin/devin",
    next: "/home/u/.local/share/devin/cli/_versions/3000.17.28/bin/devin",
    v1: "3000.17.27",
    v2: "3000.17.28",
  },
  {
    label: "nvm",
    platform: "linux",
    manager: "nvm",
    wrapper: "/home/u/.local/bin/claude-agent-acp",
    prev: "/home/u/.nvm/versions/node/v22.14.0/lib/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
    next: "/home/u/.nvm/versions/node/v22.14.1/lib/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
    v1: "0.118.1",
    v2: "0.118.2",
  },
  {
    label: "fnm",
    platform: "darwin",
    manager: "fnm",
    wrapper: "/Users/u/.local/bin/copilot",
    prev: "/Users/u/.local/share/fnm/node-versions/v24.21.0/installation/lib/node_modules/@github/copilot/npm-loader.js",
    next: "/Users/u/.local/share/fnm/node-versions/v24.22.0/installation/lib/node_modules/@github/copilot/npm-loader.js",
    v1: "1.0.129",
    v2: "1.0.130",
  },
  {
    label: "mise",
    platform: "linux",
    manager: "mise",
    wrapper: "/home/u/.local/bin/cursor-agent",
    prev: "/home/u/.local/share/mise/installs/cursor/2026.12.10/bin/cursor-agent",
    next: "/home/u/.local/share/mise/installs/cursor/2026.12.20-rc.1/bin/cursor-agent",
    v1: "2026.12.10",
    v2: "2026.12.20-rc.1",
  },
  {
    label: "volta-win32",
    platform: "win32",
    manager: "volta",
    wrapper: "C:\\Users\\u\\AppData\\Local\\Volta\\bin\\claude-agent-acp.cmd",
    prev: "C:\\Users\\u\\AppData\\Local\\Volta\\tools\\image\\packages\\@agentclientprotocol\\claude-agent-acp\\0.118.1\\dist\\index.js",
    next: "C:\\Users\\u\\AppData\\Local\\Volta\\tools\\image\\packages\\@agentclientprotocol\\claude-agent-acp\\0.118.2\\dist\\index.js",
    v1: "0.118.1",
    v2: "0.118.2",
  },
  {
    label: "scoop-win32",
    platform: "win32",
    manager: "scoop",
    wrapper: "C:\\Users\\u\\scoop\\apps\\agy\\current\\agy.exe",
    prev: "C:\\Users\\u\\scoop\\apps\\agy\\1.5.24\\agy.exe",
    next: "C:\\Users\\u\\scoop\\apps\\agy\\1.5.25\\agy.exe",
    v1: "1.5.24",
    v2: "1.5.25",
  },
] as const

export interface SixOsClientFsProfile {
  readonly id: string
  readonly launch: {
    readonly defaultCommand: string
    readonly acpVersion: string
    readonly acpPackage: string
  }
}

const COPILOT_QUALIFIED_VIEW: SixOsClientFsProfile = {
  id: "github-copilot",
  launch: { defaultCommand: "copilot", acpVersion: "1.0.129", acpPackage: "@github/copilot" },
}

const CALVER_QUALIFIED_VIEW: SixOsClientFsProfile = {
  id: "calver-peer",
  launch: { defaultCommand: "calver-peer", acpVersion: "2026.12.10", acpPackage: "@vendor/calver-peer" },
}

export interface SixOsClientFsCase {
  readonly label: string
  readonly platform: string
  readonly arch: string
  readonly profile: SixOsClientFsProfile | HarnessProfile
  readonly pkg: string
  readonly version: string
  readonly link: string
  readonly real: string
  readonly pkgJson: string
  readonly binRel: string
  readonly body: string | Uint8Array
  readonly symlinks?: Readonly<Record<string, string>>
  readonly junctions?: Readonly<Record<string, string>>
  readonly env?: Readonly<Record<string, string>>
}

export const SIX_OS_SYMLINK_CLIENT_FS_MATRIX: readonly SixOsClientFsCase[] = [
  {
    label: "darwin-arm64-homebrew-claude",
    platform: "darwin",
    arch: "arm64",
    profile: claudeAcpProfile,
    pkg: "@agentclientprotocol/claude-agent-acp",
    version: "1.6.2-beta.1",
    link: "/opt/homebrew/bin/claude-agent-acp",
    real: "/opt/homebrew/Cellar/claude-agent-acp/1.6.2-beta.1/libexec/lib/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
    pkgJson: "/opt/homebrew/Cellar/claude-agent-acp/1.6.2-beta.1/libexec/lib/node_modules/@agentclientprotocol/claude-agent-acp/package.json",
    binRel: "dist/index.js",
    body: "#!/bin/sh\nexit 0\n",
    symlinks: {
      "/opt/homebrew/bin/claude-agent-acp":
        "/opt/homebrew/Cellar/claude-agent-acp/1.6.2-beta.1/libexec/lib/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
    },
  },
  {
    label: "darwin-x64-fnm-copilot",
    platform: "darwin",
    arch: "x64",
    profile: COPILOT_QUALIFIED_VIEW,
    pkg: "@github/copilot",
    version: "1.0.130-rc.1",
    link: "/Users/u/.local/bin/copilot",
    real: "/Users/u/.local/share/fnm/node-versions/v24.21.0/installation/lib/node_modules/@github/copilot/npm-loader.js",
    pkgJson: "/Users/u/.local/share/fnm/node-versions/v24.21.0/installation/lib/node_modules/@github/copilot/package.json",
    binRel: "./npm-loader.js",
    body: "#!/bin/sh\nexit 0\n",
    symlinks: {
      "/Users/u/.local/bin/copilot":
        "/Users/u/.local/share/fnm/node-versions/v24.21.0/installation/lib/node_modules/@github/copilot/npm-loader.js",
    },
  },
  {
    label: "linux-x64-nvm-claude",
    platform: "linux",
    arch: "x64",
    profile: claudeAcpProfile,
    pkg: "@agentclientprotocol/claude-agent-acp",
    version: "0.118.2-preview.4",
    link: "/home/u/.nvm/versions/node/v22.14.0/bin/claude-agent-acp",
    real: "/home/u/.nvm/versions/node/v22.14.0/lib/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
    pkgJson: "/home/u/.nvm/versions/node/v22.14.0/lib/node_modules/@agentclientprotocol/claude-agent-acp/package.json",
    binRel: "dist/index.js",
    body: "#!/bin/sh\nexit 0\n",
    symlinks: {
      "/home/u/.nvm/versions/node/v22.14.0/bin/claude-agent-acp":
        "/home/u/.nvm/versions/node/v22.14.0/lib/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
    },
  },
  {
    label: "linux-arm64-wsl-mnt-c-calver",
    platform: "linux",
    arch: "arm64",
    profile: CALVER_QUALIFIED_VIEW,
    pkg: "@vendor/calver-peer",
    version: "2026.12.20-rc.1",
    link: "/mnt/c/Users/u/scoop/apps/calver-peer/current/bin/calver-peer.exe",
    real: "/mnt/c/Users/u/scoop/apps/calver-peer/2026.12.20-rc.1/bin/calver-peer.exe",
    pkgJson: "/mnt/c/Users/u/scoop/apps/calver-peer/2026.12.20-rc.1/package.json",
    binRel: "bin/calver-peer.exe",
    body: MZ_PE_BYTES,
    junctions: {
      "/mnt/c/Users/u/scoop/apps/calver-peer/current": "/mnt/c/Users/u/scoop/apps/calver-peer/2026.12.20-rc.1",
    },
    env: { WSL_DISTRO_NAME: "Ubuntu" },
  },
  {
    label: "win32-x64-scoop-junction-claude-exe",
    platform: "win32",
    arch: "x64",
    profile: claudeAcpProfile,
    pkg: "@agentclientprotocol/claude-agent-acp",
    version: "0.119.0-beta.2",
    link: "C:\\Users\\u\\scoop\\apps\\claude-agent-acp\\current\\bin\\claude-agent-acp.exe",
    real: "C:\\Users\\u\\scoop\\apps\\claude-agent-acp\\0.119.0-beta.2\\bin\\claude-agent-acp.exe",
    pkgJson: "C:\\Users\\u\\scoop\\apps\\claude-agent-acp\\0.119.0-beta.2\\package.json",
    binRel: "bin/claude-agent-acp.exe",
    body: MZ_PE_BYTES,
    junctions: {
      "C:\\Users\\u\\scoop\\apps\\claude-agent-acp\\current": "C:\\Users\\u\\scoop\\apps\\claude-agent-acp\\0.119.0-beta.2",
    },
    env: { PATHEXT: ".COM;.EXE;.BAT;.CMD" },
  },
  {
    label: "win32-arm64-scoop-junction-copilot-cmd",
    platform: "win32",
    arch: "arm64",
    profile: COPILOT_QUALIFIED_VIEW,
    pkg: "@github/copilot",
    version: "1.0.130-beta.1",
    link: "C:\\Users\\u\\scoop\\apps\\copilot\\current\\bin\\copilot.cmd",
    real: "C:\\Users\\u\\scoop\\apps\\copilot\\1.0.130-beta.1\\bin\\copilot.cmd",
    pkgJson: "C:\\Users\\u\\scoop\\apps\\copilot\\1.0.130-beta.1\\package.json",
    binRel: "bin/copilot.cmd",
    body: "@echo off\r\nexit /b 0\r\n",
    junctions: {
      "C:\\Users\\u\\scoop\\apps\\copilot\\current": "C:\\Users\\u\\scoop\\apps\\copilot\\1.0.130-beta.1",
    },
    env: { PATHEXT: ".COM;.EXE;.BAT;.CMD" },
  },
]

export const cleanupTrackedDirs = (trackedDirs: string[]): void => {
  for (const dir of trackedDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
}

export { REPO_ROOT }
