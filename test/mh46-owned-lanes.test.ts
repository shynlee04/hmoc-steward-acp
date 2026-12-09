// MH-46 process ownership on the native plugin path: `plugin.setup` reconciles
// the durable owned-process store, and the registered native driver owns every
// foreign engine it spawns — a failed teardown bookkeeping write never orphans
// the tree, and a cold start that lands after teardown begins is reaped before
// it can be adopted.
import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message } from "@ai-sdk/provider"
import plugin from "../index"
import type { NativeDelegationDriver } from "../src/opencode/provider-adapter"
import { probeProcess, probeProcessIdentity } from "../src/cross-os-platform"
import { createProcessOwnership, sharedProcessOwnership, type OwnedProcessRecord } from "../src/process-ownership"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"
import { stampCallNative } from "./support/native-inputs"
import { until } from "./support/drive"

const FAKE_ACP = new URL("./fake-acp.ts", import.meta.url).href
const POSIX_HOST = process.platform === "darwin" || process.platform === "linux"
const alive = (pid: number) => probeProcess(pid) === "alive"

// argv AND pid append to the marker — the pid is how a spawned engine's death
// becomes observable.
const makeFakeDevin = (dir: string, markerPath: string) => {
  const bin = join(dir, "devin")
  writeFileSync(
    bin,
    [
      `#!${process.execPath}`,
      `import { appendFileSync } from "node:fs"`,
      `appendFileSync(${JSON.stringify(markerPath)}, "pid:" + process.pid + " argv:" + process.argv.slice(2).join(" ") + "\\n")`,
      `await import(${JSON.stringify(FAKE_ACP)})`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  )
  return bin
}

const dirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []
const savedEnv: Array<[string, string | undefined]> = []
const setEnv = (key: string, value: string | undefined) => {
  if (!savedEnv.some(([k]) => k === key)) savedEnv.push([key, process.env[key]])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}
afterEach(async () => {
  for (const [key, value] of savedEnv.splice(0)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  for (const cleanup of cleanups.splice(0)) await cleanup()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const boot = async () => {
  setEnv("DEVIN_BIN", undefined)
  // A driven turn is the only spawn this file observes; startup discovery
  // would mint unrelated engines before the test's own first assertion.
  setEnv("HMOC_STEWARD_STARTUP_DISCOVERY", "0")
  const dir = mkdtempSync(join(tmpdir(), "mh46-lanes-"))
  dirs.push(dir)
  const markerPath = join(dir, "invocations.log")
  makeFakeDevin(dir, markerPath)
  setEnv("PATH", `${dir}${delimiter}${process.env.PATH ?? ""}`)
  setEnv("FAKE_ACP_LOG", join(dir, "wire.ndjson"))
  const host = pluginHostDouble({
    options: {},
    directory: dir,
    storage: hostStorage(),
    sessionGet: "child-row",
    agentGet: async () => ({ data: { permissions: [{ action: "*", resource: "*", effect: "allow" }] } }),
  })
  const cleanup = await plugin.setup(host.context)
  if (cleanup) cleanups.push(cleanup)
  const driver = host.languages.get("devin")
  if (driver === undefined) throw new Error("native devin driver was not registered")
  return { host, dir, markerPath, cleanup, driver }
}

const drive = async (driver: NativeDelegationDriver, sessionID: string) => {
  const prompt: LanguageModelV3Message[] = [{ role: "user", content: [{ type: "text", text: "hello" }] }]
  const call = stampCallNative({
    prompt,
    headers: {
      "x-opencode-session-id": sessionID,
      "x-opencode-parent-session-id": "ses_parent",
      "x-steward-kind": "primary",
    },
  } as LanguageModelV3CallOptions)
  const { stream } = await driver.doStream(call)
  const reader = stream.getReader()
  const parts: unknown[] = []
  for (; ;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

const markerPids = (markerPath: string): number[] =>
  existsSync(markerPath)
    ? [...readFileSync(markerPath, "utf8").matchAll(/pid:(\d+)/g)].flatMap((match) => (match[1] === undefined ? [] : [Number(match[1])]))
    : []

const spawnExit = async (argv: string[]) => {
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  await proc.exited
  return proc
}

const writeRecord = (dir: string, record: OwnedProcessRecord) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${record.leaderPid}.json`), JSON.stringify(record))
}

const recordFor = (overrides: Partial<OwnedProcessRecord>): OwnedProcessRecord => ({
  version: 1,
  ownerRunId: "run-OLD",
  harness: "devin",
  leaderPid: 999999,
  processGroupId: null,
  leaderStartedAt: null,
  leaderCommand: null,
  argv: ["devin", "acp"],
  startedAt: new Date().toISOString(),
  ...overrides,
})

describe("native owned-process lifecycle (MH-46)", () => {
  test("plugin setup reconciles the store: previous-run records are swept, same-run and live-concurrent-host records survive", async () => {
    if (!POSIX_HOST) return
    const ownership = sharedProcessOwnership()
    mkdirSync(ownership.storeDir, { recursive: true })

    const deadLeader = await spawnExit(["sh", "-c", "exit 0"])
    const deadHost = await spawnExit(["sh", "-c", "exit 0"])
    const staleEngine = Bun.spawn(["sleep", "30"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
    const foreignHost = Bun.spawn(["sleep", "30"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
    const concurrentEngine = Bun.spawn(["sleep", "30"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
    await until(() => alive(staleEngine.pid) && alive(foreignHost.pid) && alive(concurrentEngine.pid))
    try {
      // Seeded BEFORE setup: the plugin's own reconcile must sweep them.
      writeRecord(ownership.storeDir, recordFor({ leaderPid: deadLeader.pid, hostPid: deadHost.pid }))
      writeRecord(ownership.storeDir, recordFor({
        leaderPid: staleEngine.pid,
        processGroupId: staleEngine.pid,
        leaderStartedAt: (await probeProcessIdentity(staleEngine.pid))?.startedAt ?? null,
        leaderCommand: (await probeProcessIdentity(staleEngine.pid))?.command ?? null,
        hostPid: deadHost.pid,
      }))
      writeRecord(ownership.storeDir, recordFor({
        leaderPid: concurrentEngine.pid,
        processGroupId: concurrentEngine.pid,
        leaderStartedAt: (await probeProcessIdentity(concurrentEngine.pid))?.startedAt ?? null,
        leaderCommand: (await probeProcessIdentity(concurrentEngine.pid))?.command ?? null,
        hostPid: foreignHost.pid,
      }))
      writeRecord(ownership.storeDir, recordFor({ leaderPid: deadHost.pid, ownerRunId: ownership.runId }))

      await boot()
      await until(() => alive(staleEngine.pid) === false)
      await until(() => !existsSync(join(ownership.storeDir, `${deadLeader.pid}.json`)))
      await until(() => !existsSync(join(ownership.storeDir, `${staleEngine.pid}.json`)))

      expect(alive(concurrentEngine.pid)).toBe(true)
      expect(existsSync(join(ownership.storeDir, `${concurrentEngine.pid}.json`))).toBe(true)
      expect(existsSync(join(ownership.storeDir, `${deadHost.pid}.json`))).toBe(true)
    } finally {
      staleEngine.kill(9)
      foreignHost.kill(9)
      concurrentEngine.kill(9)
    }
  }, 20_000)

  test("a teardown whose ownership bookkeeping write fails still settles: the engine is dead, close is idempotent, and the surviving record is swept later", async () => {
    if (!POSIX_HOST) return
    const { driver, markerPath, cleanup } = await boot()
    const parts = await drive(driver, "ses_child0000000000000000000046")
    expect(parts.some((part) => (part as { type?: string }).type === "finish")).toBe(true)

    const pids = markerPids(markerPath)
    expect(pids).toHaveLength(1)
    const enginePid = pids[0]!
    expect(alive(enginePid)).toBe(true)

    const ownership = sharedProcessOwnership()
    // A read-only store dir makes the reap's record unlink throw AFTER the
    // process group is already cleared — the bookkeeping failure must never
    // leave the tree running, and the driver's close must still settle.
    chmodSync(ownership.storeDir, 0o555)
    try {
      await expect(driver.close()).resolves.toBeUndefined()
    } finally {
      chmodSync(ownership.storeDir, 0o755)
    }

    await until(() => alive(enginePid) === false)
    // Close is re-entrant: the settled teardown answers a second call.
    await expect(driver.close()).resolves.toBeUndefined()
    if (cleanup !== undefined) await cleanup()

    // The unpersisted record survives the failed unlink as durable evidence;
    // this run still owns it, so its own sweep leaves it alone and the next
    // run's reconcile reaps the dead tree.
    const survivor = join(ownership.storeDir, `${enginePid}.json`)
    await ownership.reconcileOwnedProcesses()
    expect(existsSync(survivor)).toBe(true)
    const nextRun = createProcessOwnership({ dataDir: dirname(dirname(ownership.storeDir)), runId: "run-NEXT" })
    const swept = await nextRun.reconcileOwnedProcesses()
    expect(swept.reaped.map((record) => record.leaderPid)).toContain(enginePid)
    expect(existsSync(survivor)).toBe(false)
  }, 20_000)

  test("teardown drains a cold start and reaps its engine — no orphan and no surviving record", async () => {
    if (!POSIX_HOST) return
    const { driver, dir, markerPath, cleanup } = await boot()
    const releaseFile = join(dir, "release")
    setEnv("FAKE_ACP_NEW_RELEASE", releaseFile)

    const start = drive(driver, "ses_child0000000000000000000047")
    const wireLog = join(dir, "wire.ndjson")
    await until(() => existsSync(wireLog) && readFileSync(wireLog, "utf8").includes('"session/new"'))
    const [enginePid] = markerPids(markerPath)
    expect(Number.isSafeInteger(enginePid)).toBe(true)

    // Teardown begins while the cold start is still parked in session/new.
    if (cleanup !== undefined) await cleanup()
    writeFileSync(releaseFile, "go")
    // Retirement drains the live admission instead of force-closing it: the
    // landing start settles, and the engine it spawned is reaped with its
    // record cleared — teardown never leaks the tree.
    const parts = await start
    expect(parts.length).toBeGreaterThan(0)
    await until(() => !alive(enginePid!))
    await until(() => !existsSync(join(sharedProcessOwnership().storeDir, `${enginePid}.json`)))
  }, 20_000)
})
