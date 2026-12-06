import * as path from "node:path"
import { errorCode } from "./cross-os-archive.mjs"

const IDENTITY_PROBE_TIMEOUT_MS = 3_000
const EXIT_GRACE_TIMEOUT = Symbol("exit-grace-timeout")
const VERSION_STDOUT_CAP = 64 * 1024
const VERSION_RUNNER_GRACE_MS = 250
const RUNNER_TIMEOUT = Symbol("version-runner-timeout")

const isWindows = (platform) => platform === "win32"

// Safe Windows cmd.exe /d /s /c argv escaping:
// - Rejects NUL/CR/LF control characters fail-closed.
// - Preserves clean metachar-free, space-free tokens verbatim (e.g. C:\bin\tool.cmd, acp).
// - Escapes &, |, <, >, ^, %, !, (, ) with ^ for unquoted tokens.
// - Wraps tokens containing whitespace or " in "...", doubling trailing backslashes
//   and neutralizing embedded ". cmd.exe has no backslash escape, so every `"` flips
//   its quoting state; the loop tracks that same state (`inCmdQuotes`). Inside the
//   quotes cmd.exe treats & | < > ^ ( ) literally, so they pass through verbatim;
//   only % and ! stay expanded, so the wrapper breaks out of quotes around them
//   ("^%", "^!"). Outside the quotes (after an embedded `"`) every metacharacter is
//   caret-escaped, so `a"&calc.exe` can never split the command line.
export const escapeCmdArgv = (argv) =>
  argv.map((arg) => {
    if (/[\0\r\n]/.test(arg)) {
      throw new Error("Windows cmd.exe argument contains disallowed control character")
    }
    if (arg.length === 0) return '""'
    if (!/[\s"]/.test(arg)) {
      return arg.replace(/[&|<>^%!()]/g, (ch) => `^${ch}`)
    }
    let out = '"'
    let inCmdQuotes = true
    let backslashes = 0
    for (let i = 0; i < arg.length; i += 1) {
      const ch = arg[i]
      if (ch === "\\") {
        backslashes += 1
        continue
      }
      if (ch === '"') {
        out += "\\".repeat(backslashes * 2) + '\\"'
        backslashes = 0
        inCmdQuotes = !inCmdQuotes
        continue
      }
      if (ch === "%" || ch === "!") {
        // Doubling the pending backslashes keeps them literal before the closing
        // quote of the break-out pair, which CommandLineToArgvW would otherwise
        // consume as an escape for that quote.
        out += inCmdQuotes
          ? "\\".repeat(backslashes * 2) + `"^${ch}"`
          : "\\".repeat(backslashes) + `^${ch}`
        backslashes = 0
        continue
      }
      if (backslashes > 0) {
        out += "\\".repeat(backslashes)
        backslashes = 0
      }
      out += !inCmdQuotes && /[&|<>^()]/.test(ch) ? `^${ch}` : ch
    }
    if (backslashes > 0) out += "\\".repeat(backslashes * 2)
    out += '"'
    return out
  })

const runProbeCommand = async (file, args, env) => {
  const { execFile } = await import("node:child_process")
  return new Promise((resolve) => {
    execFile(file, args, { env, timeout: IDENTITY_PROBE_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      if (error === null) {
        resolve({ ok: true, stdout: String(stdout) })
        return
      }
      resolve({ ok: false, code: errorCode(error), stdout: "" })
    })
  })
}

const parseWindowsProcessIdentity = (raw) => {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === "object") {
        const started = typeof parsed.c === "string"
          ? parsed.c.trim()
          : typeof parsed.CreationDate === "string"
            ? parsed.CreationDate.trim()
            : ""
        const command = typeof parsed.l === "string"
          ? parsed.l
          : typeof parsed.CommandLine === "string"
            ? parsed.CommandLine
            : typeof parsed.p === "string"
              ? parsed.p
              : ""
        if (started.length > 0) return { startedAt: started, command }
      }
    } catch {
      // Fall through to line-based WMIC parsing.
    }
  }
  let startedAt = ""
  let command = ""
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith("CreationDate=")) {
      startedAt = line.slice("CreationDate=".length).trim()
    } else if (line.startsWith("CommandLine=")) {
      command = line.slice("CommandLine=".length).trim()
    }
  }
  return startedAt.length > 0 ? { startedAt, command } : undefined
}

export const probeProcessIdentityFor = async (pid, win, env = {}) => {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined
  if (win) {
    const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p) { @{ c = $p.CreationDate.ToUniversalTime().ToString("o"); l = $p.CommandLine; p = $p.ExecutablePath } | ConvertTo-Json -Compress }`
    const psArgs = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script]
    for (const shell of ["powershell.exe", "powershell", "pwsh"]) {
      const res = await runProbeCommand(shell, psArgs, env)
      if (res.ok) {
        const parsed = parseWindowsProcessIdentity(res.stdout)
        if (parsed !== undefined) return parsed
        break
      }
      if (res.code !== "ENOENT") break
    }
    const wmicArgs = ["process", "where", `ProcessId=${pid}`, "get", "CreationDate,CommandLine", "/format:list"]
    for (const wmic of ["wmic", "wmic.exe"]) {
      const res = await runProbeCommand(wmic, wmicArgs, env)
      if (res.ok) {
        const parsed = parseWindowsProcessIdentity(res.stdout)
        if (parsed !== undefined) return parsed
        break
      }
      if (res.code !== "ENOENT") break
    }
    return undefined
  }
  const res = await runProbeCommand(
    "ps",
    ["-p", String(pid), "-o", "lstart=,command="],
    { ...env, LC_ALL: "C", LANG: "C" },
  )
  if (!res.ok) return undefined
  const match = /^\s*(\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(res.stdout.trim())
  if (match === null) return undefined
  return { startedAt: match[1], command: match[2] }
}

const isTrustedCommandProcessorPath = (candidate, isTrustedSearchRoot) => {
  if (!isTrustedSearchRoot(candidate, "win32")) return undefined
  const normalized = path.win32.normalize(candidate.trim())
  return path.win32.basename(normalized).toLowerCase() === "cmd.exe" ? normalized : undefined
}

export const resolveCommandProcessorWith = (ctx, io, deps) => {
  const winCtx = { ...ctx, platform: "win32" }
  const candidates = []
  const rawComSpec = deps.envVar(ctx.env, "ComSpec", "win32")
  const trustedComSpec = rawComSpec !== undefined ? isTrustedCommandProcessorPath(rawComSpec, deps.isTrustedSearchRoot) : undefined
  if (trustedComSpec !== undefined) candidates.push(trustedComSpec)
  for (const key of ["SystemRoot", "windir"]) {
    const root = deps.envVar(ctx.env, key, "win32")
    if (root !== undefined && deps.isTrustedSearchRoot(root, "win32")) {
      candidates.push(path.win32.join(path.win32.normalize(root.trim()), "System32", "cmd.exe"))
    }
  }
  const seen = new Set()
  for (const candidate of candidates) {
    const fold = candidate.toLowerCase()
    if (seen.has(fold)) continue
    seen.add(fold)
    if (deps.verifyExecutableFile(candidate, winCtx, io).ok) return candidate
  }
  throw new Error("Windows command processor (cmd.exe) could not be verified from ComSpec, SystemRoot, or windir")
}

export const normalizeSpawnArgvWith = (argv, ctx, io, commandProcessor, deps) => {
  if (!isWindows(ctx.platform)) return argv
  const command = argv[0]
  if (command === undefined || !/\.(cmd|bat)$/i.test(command)) return argv
  const safeArgv = escapeCmdArgv(argv)
  if (commandProcessor !== undefined) {
    const normalized = isTrustedCommandProcessorPath(commandProcessor, deps.isTrustedSearchRoot)
    if (normalized === undefined || !deps.verifyExecutableFile(normalized, { ...ctx, platform: "win32" }, io).ok) {
      throw new Error("Pinned Windows command processor (cmd.exe) could not be verified")
    }
    return [normalized, "/d", "/s", "/c", ...safeArgv]
  }
  return [resolveCommandProcessorWith(ctx, io, deps), "/d", "/s", "/c", ...safeArgv]
}

const boundedAwait = (op, ms, fallback, { holdDeadline = false, onSettle } = {}) =>
  new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (onSettle !== undefined) onSettle()
      resolve(value)
    }
    const timer = setTimeout(() => finish(fallback), ms)
    if (!holdDeadline && timer !== null && typeof timer === "object" && typeof timer.unref === "function") timer.unref()
    Promise.resolve()
      .then(() => op())
      .then(
        (value) => finish(value),
        () => finish(fallback),
      )
  })

const defaultRunTaskkill = async (argv) => {
  const { execFile } = await import("node:child_process")
  await new Promise((resolve, reject) => {
    execFile(argv[0], argv.slice(1), (error) => (error === null ? resolve(undefined) : reject(error)))
  })
}

const defaultListDescendants = async (pid) => {
  const { execFile } = await import("node:child_process")
  const stdout = await new Promise((resolve) => {
    execFile("ps", ["-axo", "pid=,ppid="], (error, out) => resolve(error === null ? String(out) : ""))
  })
  const childrenOf = new Map()
  for (const line of stdout.split("\n")) {
    const match = /^(\d+)\s+(\d+)\s*$/.exec(line.trim())
    if (match === null) continue
    const child = Number(match[1])
    const parent = Number(match[2])
    if (!Number.isSafeInteger(child) || child <= 1 || child === process.pid) continue
    const siblings = childrenOf.get(parent)
    if (siblings === undefined) childrenOf.set(parent, [child])
    else siblings.push(child)
  }
  const descendants = []
  const seen = new Set([pid])
  const queue = [pid]
  for (let index = 0; index < queue.length; index++) {
    for (const child of childrenOf.get(queue[index]) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      descendants.push(child)
      queue.push(child)
    }
  }
  return descendants
}

export const signalProcess = (pid, signal) => {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return
  try {
    process.kill(pid, signal)
  } catch { }
}

export const probeProcess = (pid) => {
  if (!Number.isSafeInteger(pid) || pid <= 1) return "dead"
  try {
    process.kill(pid, 0)
    return "alive"
  } catch (error) {
    return errorCode(error) === "ESRCH" ? "dead" : "alive"
  }
}

export const probeProcessGroup = (pgid) => {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return "dead"
  try {
    process.kill(-pgid, 0)
    return "alive"
  } catch (error) {
    return errorCode(error) === "ESRCH" ? "dead" : "alive"
  }
}

export const signalProcessGroup = (pgid, signal) => {
  if (!Number.isSafeInteger(pgid) || pgid <= 1 || pgid === process.pid) return
  try {
    process.kill(-pgid, signal)
  } catch { }
}

export const listProcessGroupMembers = async (pgid) => {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return []
  const { execFile } = await import("node:child_process")
  const stdout = await new Promise((resolve) => {
    execFile("ps", ["-axo", "pid=,pgid="], (error, out) => resolve(error === null ? String(out) : ""))
  })
  const members = []
  for (const line of stdout.split("\n")) {
    const match = /^(\d+)\s+(\d+)\s*$/.exec(line.trim())
    if (match === null) continue
    const pid = Number(match[1])
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue
    if (Number(match[2]) === pgid) members.push(pid)
  }
  return members
}

export const probeProcessIdentity = (pid, options = {}) => {
  if (typeof options.platform !== "string") {
    throw new Error("probeProcessIdentity requires an explicit platform")
  }
  return probeProcessIdentityFor(pid, isWindows(options.platform), options.env ?? process.env)
}

const exitedAlreadySettled = (proc) =>
  Promise.race([
    Promise.resolve(proc.exited).then(
      () => true,
      () => true,
    ),
    Promise.resolve().then(() => false),
  ])

export const terminateSubprocess = async (proc, options = {}) => {
  const graceMs = options.graceMs ?? 500
  const stageMs = options.stageMs ?? 5_000
  const settleMs = options.settleMs ?? graceMs
  const platform = options.ctx?.platform ?? options.platform
  if (typeof platform !== "string") {
    throw new Error("terminateSubprocess requires an explicit platform")
  }
  const runTaskkill = options.runTaskkill ?? defaultRunTaskkill
  const listDescendants = options.listDescendants ?? defaultListDescendants
  const signalPid = options.signalPid ?? signalProcess
  const probePid = options.probePid ?? probeProcess
  const probeGroup = options.probeGroup ?? probeProcessGroup
  const signalGroup = options.signalGroup ?? signalProcessGroup
  const listGroupMembers = options.listGroupMembers ?? listProcessGroupMembers
  const groupId = options.processGroupId
  const stdin = proc.stdin
  if (stdin !== undefined && stdin !== null && typeof stdin.end === "function") {
    try { stdin.end() } catch { }
  }
  const win = isWindows(platform)
  const signalOwned = (pids, signal) => {
    for (const pid of pids) {
      try {
        signalPid(pid, signal)
      } catch { }
    }
  }
  if (win) {
    if (await exitedAlreadySettled(proc)) {
      try {
        proc.kill()
      } catch { }
      return { cleared: false, escalated: false, survivors: [], reason: "unobserved" }
    }
    if (proc.pid === undefined) {
      try {
        proc.kill()
      } catch { }
      const settled = (await boundedAwait(() => proc.exited, graceMs, EXIT_GRACE_TIMEOUT)) !== EXIT_GRACE_TIMEOUT
      if (!settled) {
        try {
          proc.kill()
        } catch { }
        await boundedAwait(() => proc.exited, settleMs, false)
      }
      return { cleared: false, escalated: !settled, survivors: [], reason: "unobserved" }
    }
    await boundedAwait(() => runTaskkill(["taskkill", "/PID", String(proc.pid), "/T"]), stageMs, undefined)
    const settled = (await boundedAwait(() => proc.exited, graceMs, EXIT_GRACE_TIMEOUT)) !== EXIT_GRACE_TIMEOUT
    if (settled) return { cleared: true, escalated: false, survivors: [] }
    await boundedAwait(() => runTaskkill(["taskkill", "/PID", String(proc.pid), "/T", "/F"]), stageMs, undefined)
    try {
      proc.kill()
    } catch { }
    await boundedAwait(() => proc.exited, settleMs, false)
    if (probePid(proc.pid) === "alive") {
      return { cleared: false, escalated: true, survivors: [proc.pid], reason: "survivors" }
    }
    return { cleared: true, escalated: true, survivors: [] }
  }
  if (groupId !== undefined) {
    const leaderGone = () => proc.pid === undefined || probePid(proc.pid) === "dead"
    const status = async () => {
      const groupGone = probeGroup(groupId) === "dead"
      const leaderDead = leaderGone()
      if (groupGone && leaderDead) return { kind: "cleared" }
      const members = await boundedAwait(() => listGroupMembers(groupId), stageMs, undefined)
      if (members === undefined) return { kind: "unobserved" }
      const survivors = [...new Set([...members, ...(leaderDead ? [] : [proc.pid])])]
      if (survivors.length === 0) return { kind: "unobserved" }
      return { kind: "survivors", pids: survivors }
    }
    const killLeader = (signal) => {
      if (leaderGone()) return
      try {
        signalPid(proc.pid, signal)
      } catch { }
    }
    const waitGroupDead = (ms) => {
      let finished = false
      let pollTimer
      // The 15ms poll lives inside the bounded race; when the race settles
      // (dead or deadline) the pending timer is cleared and no further tick
      // can reschedule, so a leaked poller never outlives terminateSubprocess.
      const stopPolling = () => {
        finished = true
        if (pollTimer !== undefined) clearTimeout(pollTimer)
      }
      return boundedAwait(
        () =>
          new Promise((resolve) => {
            const tick = () => {
              if (finished) return
              if (probeGroup(groupId) === "dead" && leaderGone()) {
                resolve(true)
                return
              }
              pollTimer = setTimeout(tick, 15)
              if (pollTimer !== null && typeof pollTimer === "object" && typeof pollTimer.unref === "function") pollTimer.unref()
            }
            tick()
          }),
        ms,
        false,
        { onSettle: stopPolling },
      )
    }
    if ((await status()).kind === "cleared") return { cleared: true, escalated: false, survivors: [] }
    try {
      signalGroup(groupId, "SIGTERM")
    } catch { }
    killLeader("SIGTERM")
    await waitGroupDead(graceMs)
    if ((await status()).kind === "cleared") return { cleared: true, escalated: false, survivors: [] }
    try {
      signalGroup(groupId, "SIGKILL")
    } catch { }
    killLeader("SIGKILL")
    await waitGroupDead(settleMs)
    const final = await status()
    if (final.kind === "cleared") return { cleared: true, escalated: true, survivors: [] }
    if (final.kind === "survivors") return { cleared: false, escalated: true, survivors: final.pids, reason: "survivors" }
    return { cleared: false, escalated: true, survivors: [], reason: "unobserved" }
  }
  const preExited = await exitedAlreadySettled(proc)
  if (preExited || proc.pid === undefined) {
    try {
      proc.kill()
    } catch { }
    if (preExited) return { cleared: false, escalated: false, survivors: [], reason: "unobserved" }
    const settled = (await boundedAwait(() => proc.exited, graceMs, EXIT_GRACE_TIMEOUT)) !== EXIT_GRACE_TIMEOUT
    if (!settled) {
      try {
        proc.kill(9)
      } catch { }
      await boundedAwait(() => proc.exited, settleMs, false)
      return { cleared: false, escalated: true, survivors: [], reason: "unobserved" }
    }
    return { cleared: false, escalated: false, survivors: [], reason: "unobserved" }
  }
  const CENSUS_TIMEOUT = Symbol("census-timeout")
  const census = await boundedAwait(() => listDescendants(proc.pid), stageMs, CENSUS_TIMEOUT)
  const observed = census !== CENSUS_TIMEOUT
  const descendants = observed ? census : []
  signalOwned(descendants, "SIGTERM")
  try {
    proc.kill()
  } catch { }
  const settled = (await boundedAwait(() => proc.exited, graceMs, EXIT_GRACE_TIMEOUT)) !== EXIT_GRACE_TIMEOUT
  let escalated = false
  let union = descendants
  if (!settled || descendants.length > 0) {
    escalated = true
    const recensus = settled ? [] : await boundedAwait(() => listDescendants(proc.pid), stageMs, [])
    union = [...new Set([...descendants, ...recensus])]
    signalOwned(union, "SIGKILL")
    if (!settled) {
      try {
        proc.kill(9)
      } catch { }
    }
  }
  if (!settled) await boundedAwait(() => proc.exited, settleMs, false)
  const survivors = []
  if (!settled && probePid(proc.pid) === "alive") survivors.push(proc.pid)
  for (const pid of union) {
    if (probePid(pid) === "alive") survivors.push(pid)
  }
  if (observed && survivors.length === 0 && (settled || probePid(proc.pid) !== "alive")) {
    return { cleared: true, escalated, survivors: [] }
  }
  if (!observed) return { cleared: false, escalated, survivors, reason: "unobserved" }
  return { cleared: false, escalated, survivors, reason: "survivors" }
}

const defaultVersionRunner = async (argv, timeoutMs) => {
  const { spawn } = await import("node:child_process")
  return await new Promise((resolve) => {
    let child
    try {
      child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "ignore"] })
    } catch (error) {
      resolve({ exitCode: null, stdout: "", failed: error })
      return
    }
    if (typeof child.unref === "function") child.unref()
    if (typeof child.stdout?.unref === "function") child.stdout.unref()
    const chunks = []
    let captured = 0
    let settled = false
    const finish = (outcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ exitCode: null, stdout: Buffer.concat(chunks).toString("utf8"), ...outcome })
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL")
      } catch { }
      finish({ timedOut: true })
    }, timeoutMs)
    if (timer !== null && typeof timer === "object" && typeof timer.unref === "function") timer.unref()
    child.stdout?.on("data", (chunk) => {
      if (captured >= VERSION_STDOUT_CAP) return
      const take = chunk.subarray(0, VERSION_STDOUT_CAP - captured)
      captured += take.length
      chunks.push(take)
    })
    child.on("error", (error) => finish({ failed: error }))
    child.on("close", (code) => finish({ exitCode: typeof code === "number" ? code : null }))
  })
}

export const versionSpawnWith = async (executable, argv, options, normalizeFn, resolveEnvFn) => {
  const timeoutMs = options.timeoutMs ?? 5_000
  const ctx = resolveEnvFn(options.ctx ?? {})
  let command
  try {
    command = normalizeFn([executable, ...argv], ctx, options.io)
  } catch {
    return { ok: false, exitCode: null, stdout: "", reason: "spawn-failed" }
  }
  const run = options.spawn ?? defaultVersionRunner
  const outcome = await boundedAwait(
    () => run(command, timeoutMs),
    timeoutMs + VERSION_RUNNER_GRACE_MS,
    RUNNER_TIMEOUT,
    { holdDeadline: true },
  )
  if (outcome === RUNNER_TIMEOUT || outcome === null || typeof outcome !== "object") {
    return { ok: false, exitCode: null, stdout: "", reason: "timeout" }
  }
  const stdout = typeof outcome.stdout === "string" ? outcome.stdout : ""
  const exitCode = typeof outcome.exitCode === "number" ? outcome.exitCode : null
  if (outcome.failed !== undefined) return { ok: false, exitCode, stdout, reason: "spawn-failed" }
  if (outcome.timedOut === true) return { ok: false, exitCode, stdout, reason: "timeout" }
  if (exitCode === 0) return { ok: true, exitCode, stdout }
  return { ok: false, exitCode, stdout, reason: "nonzero-exit" }
}
