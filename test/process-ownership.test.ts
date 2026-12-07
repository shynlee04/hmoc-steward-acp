// MH-46: owned foreign process trees. Real detached spawns — the POSIX
// acceptance rows run against the live host because only a real process
// group proves a reparented orphan was reaped; injected-ops variants drive
// the win32 record shapes. Every test carries an explicit timeout per the
// subprocess-test-timeouts contract.
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createProcessOwnership,
  PLUGIN_ID,
  type OwnedProcessRecord,
  type OwnedProcessReport,
} from "../src/process-ownership"
import {
  listProcessGroupMembers,
  probeProcess,
  probeProcessGroup,
  probeProcessIdentity,
  signalProcess,
  signalProcessGroup,
  type ProcessIdentity,
} from "../src/cross-os-platform"

const POSIX_HOST = process.platform === "darwin" || process.platform === "linux"

const dirs: string[] = []
const spawned: Array<{ kill(signal?: number | NodeJS.Signals): void }> = []

const tmpdirFor = () => {
  const dir = mkdtempSync(join(tmpdir(), "mh46-ownership-"))
  dirs.push(dir)
  return dir
}

const spawnDetached = (argv: string[]) => {
  const proc = Bun.spawn(argv, {
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  })
  spawned.push(proc)
  return proc
}

// Poll a condition — the leader's exit and the grandchild's file write are
// separate observable facts, never assumed.
const untilTrue = async (f: () => boolean | Promise<boolean>, ms = 4_000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await f()) return
    await Bun.sleep(10)
  }
  throw new Error("condition never became true")
}

const alive = (pid: number) => probeProcess(pid) === "alive"
const groupAlive = (pgid: number) => probeProcessGroup(pgid) === "alive"

afterEach(() => {
  for (const proc of spawned.splice(0)) {
    try {
      proc.kill(9)
    } catch { }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("process-ownership (MH-46) — owned group reaps, real detached spawns", () => {
  // Acceptance (a): the measured launcher shape — `sh` exits, `sleep`
  // survives reparented to init inside the leader's process group. A
  // group-owned reap kills the grandchild and the group proves it.
  test("(a) a detached launcher whose grandchild outlives it is reaped whole — grandchild ESRCH, group dead, cleared receipt", async () => {
    if (!POSIX_HOST) return
    const dir = tmpdirFor()
    const childFile = join(dir, "child.pid")
    const proc = spawnDetached(["sh", "-c", `sleep 60 & echo $! > "${childFile}"`])
    const reports: OwnedProcessReport[] = []
    const ownership = createProcessOwnership({ dataDir: dir, runId: "run-a", report: (r) => reports.push(r) })
    const record = await ownership.recordOwnedProcess({
      harness: "devin",
      leaderPid: proc.pid,
      processGroupId: proc.pid,
      argv: ["sh", "-c", "sleep 60 & …"],
    })
    await proc.exited
    await untilTrue(() => existsSync(childFile))
    const childPid = Number(readFileSync(childFile, "utf8").trim())
    await untilTrue(() => alive(childPid))
    // The orphan survived its leader and sits in the recorded group.
    expect(probeProcess(proc.pid)).toBe("dead")
    expect(groupAlive(proc.pid)).toBe(true)

    const receipt = await ownership.reapOwnedProcess({ record, proc })
    expect(receipt).toEqual({ cleared: true, escalated: false, survivors: [] })
    expect(probeProcess(childPid)).toBe("dead")
    expect(groupAlive(proc.pid)).toBe(false)
    expect(existsSync(join(ownership.storeDir, `${proc.pid}.json`))).toBe(false)
    expect(reports).toEqual([])
  }, 10_000)

  // Acceptance (d): a second reap of a dead group is signal-free success.
  test("(d) a second reap of an already-cleared group signals nothing", async () => {
    if (!POSIX_HOST) return
    const dir = tmpdirFor()
    const proc = spawnDetached(["sh", "-c", "sleep 60 & sleep 60 & wait"])
    const signals: Array<readonly [number, string | number | NodeJS.Signals | undefined]> = []
    const ownership = createProcessOwnership({
      dataDir: dir,
      runId: "run-d",
      report: () => { },
      ops: {
        signalGroup: (pgid, signal) => {
          signals.push([pgid, signal])
          signalProcessGroup(pgid, signal)
        },
        signalPid: (pid, signal) => {
          signals.push([pid, signal])
          signalProcess(pid, signal)
        },
      },
    })
    const record = await ownership.recordOwnedProcess({
      harness: "devin",
      leaderPid: proc.pid,
      processGroupId: proc.pid,
      argv: ["sh", "-c", "sleep 60 & sleep 60 & wait"],
    })
    const first = await ownership.reapOwnedProcess({ record, proc })
    expect(first.cleared).toBe(true)
    signals.length = 0
    const second = await ownership.reapOwnedProcess({ record, proc })
    expect(second).toEqual({ cleared: true, escalated: false, survivors: [] })
    expect(signals).toEqual([])
  }, 10_000)

  // Acceptance (c): a group that survives SIGTERM takes exactly one
  // SIGKILL escalation — bounded, cleared, escalated:true.
  test("(c) a TERM-ignoring group escalates once to SIGKILL and clears within the bound", async () => {
    if (!POSIX_HOST) return
    const dir = tmpdirFor()
    // The shell traps TERM and keeps respawning sleeps — the group cannot
    // drain on TERM alone.
    const proc = spawnDetached(["sh", "-c", 'trap "" TERM; while :; do sleep 1; done'])
    const ownership = createProcessOwnership({ dataDir: dir, runId: "run-c", report: () => { } })
    const record = await ownership.recordOwnedProcess({
      harness: "devin",
      leaderPid: proc.pid,
      processGroupId: proc.pid,
      argv: ["sh", "-c", 'trap "" TERM; while :; do sleep 1; done'],
    })
    const started = Date.now()
    const receipt = await ownership.reapOwnedProcess({ record, proc }, { graceMs: 150, settleMs: 500 })
    expect(receipt).toEqual({ cleared: true, escalated: true, survivors: [] })
    expect(groupAlive(proc.pid)).toBe(false)
    expect(Date.now() - started).toBeLessThan(8_000)
  }, 10_000)

  // Acceptance (e): a handle whose leader and group are already gone is
  // signal-free success — the reconcile path's ESRCH-is-cleared rule.
  test("(e) a record whose leader and group are already gone returns cleared with zero signals", async () => {
    if (!POSIX_HOST) return
    const dir = tmpdirFor()
    const proc = spawnDetached(["sh", "-c", "exit 0"])
    await proc.exited
    await untilTrue(() => probeProcess(proc.pid) === "dead")
    const signals: Array<readonly [number, unknown]> = []
    const ownership = createProcessOwnership({
      dataDir: dir,
      runId: "run-e",
      report: () => { },
      ops: {
        signalGroup: (pgid, signal) => {
          signals.push([pgid, signal])
        },
        signalPid: (pid, signal) => {
          signals.push([pid, signal])
        },
      },
    })
    const record = await ownership.recordOwnedProcess({
      harness: "devin",
      leaderPid: proc.pid,
      processGroupId: proc.pid,
      argv: ["sh", "-c", "exit 0"],
    })
    const receipt = await ownership.reapOwnedProcess({ record, proc })
    expect(receipt).toEqual({ cleared: true, escalated: false, survivors: [] })
    expect(signals).toEqual([])
  }, 10_000)

  // Acceptance (b): a look-alike outside the owned group is never
  // signalled — the reap only touches the recorded group.
  test("(b) a look-alike process outside the owned group survives the reap untouched", async () => {
    if (!POSIX_HOST) return
    const dir = tmpdirFor()
    const owned = spawnDetached(["sh", "-c", "sleep 60 & wait"])
    const lookAlike = spawnDetached(["sleep", "30"])
    const ownership = createProcessOwnership({ dataDir: dir, runId: "run-b", report: () => { } })
    const record = await ownership.recordOwnedProcess({
      harness: "devin",
      leaderPid: owned.pid,
      processGroupId: owned.pid,
      argv: ["sh", "-c", "sleep 60 & wait"],
    })
    await untilTrue(() => alive(lookAlike.pid))
    const receipt = await ownership.reapOwnedProcess({ record, proc: owned })
    expect(receipt.cleared).toBe(true)
    expect(alive(lookAlike.pid)).toBe(true)
    expect(groupAlive(lookAlike.pid)).toBe(true)
    lookAlike.kill(9)
  }, 10_000)
})

describe("process-ownership — reconcile of previous-run records (MH-46)", () => {
  test("a previous-run record with a proven identity is reaped and dropped", async () => {
    if (!POSIX_HOST) return
    const dir = tmpdirFor()
    const proc = spawnDetached(["sleep", "30"])
    await untilTrue(() => alive(proc.pid))
    const identity = await probeProcessIdentity(proc.pid)
    expect(identity).not.toBeUndefined()
    const storeDir = join(dir, PLUGIN_ID, "owned-processes")
    const ownership = createProcessOwnership({ dataDir: dir, runId: "run-NEW", report: () => { } })
    const record: OwnedProcessRecord = {
      version: 1,
      ownerRunId: "run-OLD",
      harness: "devin",
      leaderPid: proc.pid,
      processGroupId: proc.pid,
      leaderStartedAt: identity!.startedAt,
      leaderCommand: identity!.command,
      argv: ["sleep", "30"],
      startedAt: new Date().toISOString(),
    }
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(join(storeDir, `${proc.pid}.json`), JSON.stringify(record))

    const result = await ownership.reconcileOwnedProcesses()
    expect(result.reaped.map((r) => r.leaderPid)).toEqual([proc.pid])
    expect(result.unverified).toEqual([])
    expect(alive(proc.pid)).toBe(false)
    expect(groupAlive(proc.pid)).toBe(false)
    expect(existsSync(join(storeDir, `${proc.pid}.json`))).toBe(false)
  }, 10_000)

  test("an identity mismatch is reported unverified and never signalled — a reused pid is a stranger's process", async () => {
    if (!POSIX_HOST) return
    const dir = tmpdirFor()
    const proc = spawnDetached(["sleep", "30"])
    await untilTrue(() => alive(proc.pid))
    const reports: OwnedProcessReport[] = []
    const signals: Array<readonly [number, unknown]> = []
    const ownership = createProcessOwnership({
      dataDir: dir,
      runId: "run-NEW",
      report: (r) => reports.push(r),
      ops: {
        signalGroup: (pgid, signal) => {
          signals.push([pgid, signal])
        },
        signalPid: (pid, signal) => {
          signals.push([pid, signal])
        },
      },
    })
    const record: OwnedProcessRecord = {
      version: 1,
      ownerRunId: "run-OLD",
      harness: "devin",
      leaderPid: proc.pid,
      processGroupId: proc.pid,
      leaderStartedAt: "Bogus Start Time",
      leaderCommand: "bogus-command-not-sleep",
      argv: ["bogus"],
      startedAt: new Date().toISOString(),
    }
    const storeDir = join(dir, PLUGIN_ID, "owned-processes")
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(join(storeDir, `${proc.pid}.json`), JSON.stringify(record))

    const result = await ownership.reconcileOwnedProcesses()
    expect(result.reaped).toEqual([])
    expect(result.unverified).toHaveLength(1)
    expect(result.unverified[0]?.record?.leaderPid).toBe(proc.pid)
    expect(reports).toEqual([
      expect.objectContaining({ kind: "unverified", leaderPid: proc.pid, detail: "identity-mismatch" }),
    ])
    expect(signals).toEqual([])
    expect(alive(proc.pid)).toBe(true)
    expect(existsSync(join(storeDir, `${proc.pid}.json`))).toBe(false)
    proc.kill(9)
  }, 10_000)

  test("a record whose group already died drops quietly — ESRCH is a cleared receipt", async () => {
    if (!POSIX_HOST) return
    const dir = tmpdirFor()
    const proc = spawnDetached(["sh", "-c", "exit 0"])
    await proc.exited
    await untilTrue(() => probeProcess(proc.pid) === "dead" && probeProcessGroup(proc.pid) === "dead")
    const ownership = createProcessOwnership({ dataDir: dir, runId: "run-NEW", report: () => { } })
    const storeDir = join(dir, PLUGIN_ID, "owned-processes")
    const record: OwnedProcessRecord = {
      version: 1,
      ownerRunId: "run-OLD",
      harness: "devin",
      leaderPid: proc.pid,
      processGroupId: proc.pid,
      leaderStartedAt: null,
      leaderCommand: null,
      argv: ["sh", "-c", "exit 0"],
      startedAt: new Date().toISOString(),
    }
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(join(storeDir, `${proc.pid}.json`), JSON.stringify(record))

    const result = await ownership.reconcileOwnedProcesses()
    expect(result.reaped.map((r) => r.leaderPid)).toEqual([proc.pid])
    expect(result.unverified).toEqual([])
    expect(existsSync(join(storeDir, `${proc.pid}.json`))).toBe(false)
  }, 10_000)

  test("a record owned by the CURRENT run is never touched by reconcile", async () => {
    if (!POSIX_HOST) return
    const dir = tmpdirFor()
    const proc = spawnDetached(["sleep", "30"])
    await untilTrue(() => alive(proc.pid))
    const reports: OwnedProcessReport[] = []
    const ownership = createProcessOwnership({
      dataDir: dir,
      runId: "run-CURRENT",
      report: (r) => reports.push(r),
    })
    const record = await ownership.recordOwnedProcess({
      harness: "devin",
      leaderPid: proc.pid,
      processGroupId: proc.pid,
      argv: ["sleep", "30"],
    })
    const result = await ownership.reconcileOwnedProcesses()
    expect(result.reaped).toEqual([])
    expect(result.unverified).toEqual([])
    expect(reports).toEqual([])
    expect(alive(proc.pid)).toBe(true)
    expect(existsSync(join(ownership.storeDir, `${record.leaderPid}.json`))).toBe(true)
    proc.kill(9)
  }, 10_000)

  // U2/R2: a record whose owning HOST process is still alive belongs to a
  // live concurrent run (a second OpenCode/plugin instance sharing the data
  // root) — reconcile leaves it entirely alone: file stays, no signals, no
  // bucket. Only a dead hostPid (or this same host's previous generation)
  // is "previous-run".
  test("a live-concurrent-host record is never swept — file and engine survive untouched", async () => {
    if (!POSIX_HOST) return
    const dir = tmpdirFor()
    const foreignHost = spawnDetached(["sleep", "30"])
    const engine = spawnDetached(["sleep", "30"])
    await untilTrue(() => alive(foreignHost.pid) && alive(engine.pid))
    const signals: Array<readonly [number, unknown]> = []
    const ownership = createProcessOwnership({
      dataDir: dir,
      runId: "run-NEW",
      report: () => { },
      ops: {
        signalGroup: (pgid, signal) => {
          signals.push([pgid, signal])
        },
        signalPid: (pid, signal) => {
          signals.push([pid, signal])
        },
      },
    })
    const record: OwnedProcessRecord = {
      version: 1,
      ownerRunId: "run-OTHER-HOST",
      harness: "devin",
      leaderPid: engine.pid,
      processGroupId: engine.pid,
      leaderStartedAt: null,
      leaderCommand: null,
      argv: ["sleep", "30"],
      startedAt: new Date().toISOString(),
      hostPid: foreignHost.pid,
    }
    const storeDir = join(dir, PLUGIN_ID, "owned-processes")
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(join(storeDir, `${engine.pid}.json`), JSON.stringify(record))

    const result = await ownership.reconcileOwnedProcesses()
    expect(result.reaped).toEqual([])
    expect(result.uncleared).toEqual([])
    expect(result.unverified).toEqual([])
    expect(signals).toEqual([])
    expect(alive(engine.pid)).toBe(true)
    expect(existsSync(join(storeDir, `${engine.pid}.json`))).toBe(true)
    engine.kill(9)
    foreignHost.kill(9)
  }, 10_000)

  // Hot-reload lifecycle gap: a same-process plugin re-setup mints a NEW
  // runId while `process.pid` is unchanged. The previous generation's record
  // still names a live engine whose admitted turn is draining — the retiring
  // owner drains and reaps its OWN engine, so a newer generation in the SAME
  // live host must not sweep it as an orphan. `ownerRunId` alone cannot carry
  // this: the runId legitimately differs across a re-setup.
  test("a live same-host record from a previous generation is never swept — the retiring owner still owns it", async () => {
    if (!POSIX_HOST) return
    const dir = tmpdirFor()
    const proc = spawnDetached(["sleep", "30"])
    await untilTrue(() => alive(proc.pid))
    const signals: Array<readonly [number, unknown]> = []
    const reports: OwnedProcessReport[] = []
    const ops = {
      signalGroup: (pgid: number, signal: number | NodeJS.Signals) => {
        signals.push([pgid, signal])
      },
      signalPid: (pid: number, signal: number | NodeJS.Signals) => {
        signals.push([pid, signal])
      },
    }
    // Generation A mints the record for its admitted turn on the live host.
    const genA = createProcessOwnership({ dataDir: dir, runId: "run-gen-A", report: () => { } })
    const record = await genA.recordOwnedProcess({
      harness: "devin",
      leaderPid: proc.pid,
      processGroupId: proc.pid,
      argv: ["sleep", "30"],
    })
    expect(record.hostPid).toBe(process.pid)
    // Generation B re-sets up in the SAME live host process with a fresh runId.
    const genB = createProcessOwnership({
      dataDir: dir,
      runId: "run-gen-B",
      report: (r) => reports.push(r),
      ops,
    })
    const result = await genB.reconcileOwnedProcesses()
    expect(signals).toEqual([])
    expect(reports).toEqual([])
    expect(result.reaped).toEqual([])
    expect(result.uncleared).toEqual([])
    expect(result.unverified).toEqual([])
    expect(alive(proc.pid)).toBe(true)
    expect(existsSync(join(genB.storeDir, `${proc.pid}.json`))).toBe(true)
    // The owning generation still drains and reaps it exactly once.
    const receipt = await genA.reapOwnedProcess({ record, proc })
    expect(receipt.cleared).toBe(true)
    expect(existsSync(join(genB.storeDir, `${proc.pid}.json`))).toBe(false)
  }, 10_000)

  // The generation guard must not become a leak: a record whose host pid
  // matches but whose host GENERATION does not is a real restart that reused
  // this pid — its still-live engine is a genuine previous-run orphan and is
  // reaped exactly as before.
  test("a same-pid record minted by a DEAD host generation is still reaped — host pid reuse stays fail-closed", async () => {
    if (!POSIX_HOST) return
    const dir = tmpdirFor()
    const proc = spawnDetached(["sleep", "30"])
    await untilTrue(() => alive(proc.pid))
    const identity = await probeProcessIdentity(proc.pid)
    expect(identity).not.toBeUndefined()
    const ownership = createProcessOwnership({ dataDir: dir, runId: "run-NEW", report: () => { } })
    const storeDir = join(dir, PLUGIN_ID, "owned-processes")
    const record: OwnedProcessRecord = {
      version: 1,
      ownerRunId: "run-DEAD",
      harness: "devin",
      leaderPid: proc.pid,
      processGroupId: proc.pid,
      leaderStartedAt: identity!.startedAt,
      leaderCommand: identity!.command,
      argv: ["sleep", "30"],
      startedAt: new Date().toISOString(),
      hostPid: process.pid,
      hostGeneration: "a-generation-this-process-does-not-carry",
    }
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(join(storeDir, `${proc.pid}.json`), JSON.stringify(record))

    const result = await ownership.reconcileOwnedProcesses()
    expect(result.reaped.map((r) => r.leaderPid)).toEqual([proc.pid])
    expect(result.unverified).toEqual([])
    expect(alive(proc.pid)).toBe(false)
    expect(groupAlive(proc.pid)).toBe(false)
    expect(existsSync(join(storeDir, `${proc.pid}.json`))).toBe(false)
  }, 10_000)

  // A record minted by recordOwnedProcess carries the host pid — the
  // concurrent-run guard's whole evidence.
  test("recordOwnedProcess stamps hostPid — a dead-host previous-run record still reconciles", async () => {
    if (!POSIX_HOST) return
    const dir = tmpdirFor()
    const proc = spawnDetached(["sleep", "30"])
    await untilTrue(() => alive(proc.pid))
    const ownership = createProcessOwnership({ dataDir: dir, runId: "run-host", report: () => { } })
    const record = await ownership.recordOwnedProcess({
      harness: "devin",
      leaderPid: proc.pid,
      processGroupId: proc.pid,
      argv: ["sleep", "30"],
    })
    expect(record.hostPid).toBe(process.pid)
    const onDisk = JSON.parse(readFileSync(join(ownership.storeDir, `${proc.pid}.json`), "utf8"))
    expect(onDisk.hostPid).toBe(process.pid)
    proc.kill(9)
    await ownership.reapOwnedProcess({ record, proc })
  }, 10_000)

  // Ownership is group/pid signals plus census only — never a name-based or
  // text-matched kill. The changed surface is scanned verbatim.
  test("no name-kill primitive exists on the owned-process surface (MH-46)", async () => {
    const forbidden = /\b(pkill|killall|pgrep)\b|ps[^\n]*\|\s*(xargs\s+)?kill/
    for (const rel of [
      "src/process-ownership.ts",
      "src/cross-os-platform.mjs",
      "src/acp.ts",
      "src/delegation/server.ts",
      "src/opencode/provider-adapter.ts",
      "src/opencode/runtime/engine-session.ts",
    ]) {
      const source = readFileSync(join(import.meta.dirname, "..", rel), "utf8")
      expect(forbidden.test(source), `${rel} must not name-kill`).toBe(false)
    }
  }, 10_000)

  test("a malformed record file is reported unverified and removed — corrupt is not empty", async () => {
    const dir = tmpdirFor()
    const reports: OwnedProcessReport[] = []
    const ownership = createProcessOwnership({ dataDir: dir, runId: "run-NEW", report: (r) => reports.push(r) })
    const storeDir = join(dir, PLUGIN_ID, "owned-processes")
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(join(storeDir, "99999.json"), "{ not json")

    const result = await ownership.reconcileOwnedProcesses()
    expect(result.unverified).toEqual([{ file: "99999.json", record: null }])
    expect(reports).toEqual([
      expect.objectContaining({ kind: "unverified", detail: "malformed-record" }),
    ])
    expect(existsSync(join(storeDir, "99999.json"))).toBe(false)
  }, 10_000)

  test("the store lives under <data>/<pluginId>/owned-processes and records carry the owned identity", async () => {
    if (!POSIX_HOST) return
    const dir = tmpdirFor()
    const proc = spawnDetached(["sleep", "30"])
    const ownership = createProcessOwnership({ dataDir: dir, runId: "run-store", report: () => { } })
    const record = await ownership.recordOwnedProcess({
      harness: "antigravity",
      leaderPid: proc.pid,
      processGroupId: proc.pid,
      argv: ["sleep", "30"],
    })
    const expectedDir = join(dir, PLUGIN_ID, "owned-processes")
    expect(ownership.storeDir).toBe(expectedDir)
    expect(record.ownerRunId).toBe("run-store")
    expect(record.leaderPid).toBe(proc.pid)
    expect(record.processGroupId).toBe(proc.pid)
    expect(record.argv).toEqual(["sleep", "30"])
    const identity = await probeProcessIdentity(proc.pid)
    expect(record.leaderStartedAt).toBe(identity!.startedAt)
    expect(record.leaderCommand).toBe(identity!.command)
    const onDisk = JSON.parse(readFileSync(join(expectedDir, `${proc.pid}.json`), "utf8"))
    expect(onDisk.ownerRunId).toBe("run-store")
    proc.kill(9)
    await ownership.reapOwnedProcess({ record, proc })
  }, 10_000)

  test("group membership is enumerable through the cross-OS seam while members live (MH-46 census)", async () => {
    if (!POSIX_HOST) return
    const proc = spawnDetached(["sh", "-c", "sleep 30 & exec sleep 30"])
    await untilTrue(async () => (await listProcessGroupMembers(proc.pid)).length >= 1)
    const members = await listProcessGroupMembers(proc.pid)
    expect(members.length).toBeGreaterThanOrEqual(1)
    expect(members).toContain(proc.pid)
    proc.kill(9)
  }, 10_000)
})

// Record-only handles (the `{record}` reap path U2 drives) and the win32
// record shapes — all ops injected, no real process is spawned or
// signalled, so these run on any host.
describe("process-ownership — record-only reaps and win32 record shapes (MH-46)", () => {
  const recordFile = (dir: string, record: OwnedProcessRecord) => {
    const storeDir = join(dir, PLUGIN_ID, "owned-processes")
    mkdirSync(storeDir, { recursive: true })
    const file = join(storeDir, `${record.leaderPid}.json`)
    writeFileSync(file, JSON.stringify(record))
    return file
  }
  const recordFixture = (overrides: Partial<OwnedProcessRecord> = {}): OwnedProcessRecord => ({
    version: 1,
    ownerRunId: "run-OLD",
    harness: "devin",
    leaderPid: 4242,
    processGroupId: 4242,
    leaderStartedAt: null,
    leaderCommand: null,
    argv: ["fixture-engine"],
    startedAt: new Date().toISOString(),
    ...overrides,
  })

  // The fabricated `exited` on a record-only handle stays pending while
  // the group outlives its leader — gating the leader signal on that
  // promise signals a dead (reuse-eligible) pid. The live probe is the
  // only honest gate.
  test("a record-only reap whose leader probe reads dead sends zero leader signals — the group still takes the full escalation", async () => {
    const dir = tmpdirFor()
    const groupSignals: Array<readonly [number, number | NodeJS.Signals]> = []
    const pidSignals: Array<readonly [number, number | NodeJS.Signals]> = []
    const reports: OwnedProcessReport[] = []
    let killSent = false
    const ownership = createProcessOwnership({
      dataDir: dir,
      runId: "run-NEW",
      ctx: { platform: "darwin" },
      report: (r) => reports.push(r),
      ops: {
        probePid: (pid) => (pid === 4242 ? "dead" : "alive"),
        probeGroup: () => (killSent ? "dead" : "alive"),
        signalGroup: (pgid, signal) => {
          groupSignals.push([pgid, signal])
          if (signal === "SIGKILL") killSent = true
        },
        signalPid: (pid, signal) => {
          pidSignals.push([pid, signal])
        },
        listGroupMembers: async () => (killSent ? [] : [4401]),
      },
    })
    const record = recordFixture()
    const file = recordFile(dir, record)

    const receipt = await ownership.reapOwnedProcess({ record }, { graceMs: 15, settleMs: 10 })
    expect(pidSignals).toEqual([])
    expect(groupSignals).toEqual([
      [4242, "SIGTERM"],
      [4242, "SIGKILL"],
    ])
    expect(receipt).toEqual({ cleared: true, escalated: true, survivors: [] })
    expect(reports).toEqual([])
    expect(existsSync(file)).toBe(false)
  }, 10_000)

  test("a record-only reap whose group survives SIGKILL reports the named survivor — still zero leader signals", async () => {
    const dir = tmpdirFor()
    const groupSignals: Array<readonly [number, number | NodeJS.Signals]> = []
    const pidSignals: Array<readonly [number, number | NodeJS.Signals]> = []
    const reports: OwnedProcessReport[] = []
    const record = recordFixture()
    recordFile(dir, record)
    const ownership = createProcessOwnership({
      dataDir: dir,
      runId: "run-NEW",
      ctx: { platform: "darwin" },
      report: (r) => reports.push(r),
      ops: {
        probePid: (pid) => (pid === 4242 ? "dead" : "alive"),
        probeGroup: () => "alive",
        signalGroup: (pgid, signal) => {
          groupSignals.push([pgid, signal])
        },
        signalPid: (pid, signal) => {
          pidSignals.push([pid, signal])
        },
        listGroupMembers: async () => [4401],
      },
    })

    const receipt = await ownership.reapOwnedProcess({ record }, { graceMs: 15, settleMs: 10 })
    expect(pidSignals).toEqual([])
    expect(groupSignals).toEqual([
      [4242, "SIGTERM"],
      [4242, "SIGKILL"],
    ])
    expect(receipt).toEqual({ cleared: false, escalated: true, survivors: [4401], reason: "survivors" })
    expect(reports).toEqual([
      expect.objectContaining({
        kind: "reap",
        source: "close",
        leaderPid: 4242,
        receipt: { cleared: false, escalated: true, survivors: [4401], reason: "survivors" },
      }),
    ])
    // Uncleared: the record stays on disk for a later retry.
    expect(existsSync(join(ownership.storeDir, "4242.json"))).toBe(true)
  }, 10_000)

  // The win32 record shape (`processGroupId: null`) reaps through the
  // taskkill /T branch — no POSIX group op is ever forwarded.
  test("a win32 record reaps through taskkill /T — group ops are never invoked", async () => {
    const dir = tmpdirFor()
    const taskkills: string[][] = []
    const groupSignals: Array<readonly [number, number | NodeJS.Signals]> = []
    const pidSignals: Array<readonly [number, number | NodeJS.Signals]> = []
    let leaderAlive = true
    const ownership = createProcessOwnership({
      dataDir: dir,
      runId: "run-win",
      ctx: { platform: "win32", env: { SystemRoot: "C:\\Windows" } },
      report: () => { },
      ops: {
        probePid: (pid) => (pid === 4242 && leaderAlive ? "alive" : "dead"),
        signalPid: (pid, signal) => {
          pidSignals.push([pid, signal])
        },
        signalGroup: (pgid, signal) => {
          groupSignals.push([pgid, signal])
        },
        listGroupMembers: async () => {
          throw new Error("win32 has no process-group census")
        },
        runTaskkill: async (argv) => {
          taskkills.push([...argv])
          leaderAlive = false
        },
      },
    })
    const record = recordFixture({ ownerRunId: "run-win", harness: "antigravity", processGroupId: null })
    const file = recordFile(dir, record)

    const receipt = await ownership.reapOwnedProcess({ record }, { graceMs: 200, settleMs: 100 })
    expect(taskkills).toEqual([["C:\\Windows\\System32\\taskkill.exe", "/PID", "4242", "/T"]])
    expect(groupSignals).toEqual([])
    expect(pidSignals).toEqual([])
    expect(receipt).toEqual({ cleared: true, escalated: false, survivors: [] })
    expect(existsSync(file)).toBe(false)
  }, 10_000)

  // U2 wiring rule: a record can only ever carry the child's OWN detached
  // group — `processGroupId === leaderPid` is the provable shape. Any other
  // claimed group (the host's, a foreign session's) is clamped to null at
  // record time and never reaches a group signal at reap.
  test("a record claiming a group that is not the leader's own is stored null and reaps with zero group ops", async () => {
    const dir = tmpdirFor()
    const groupSignals: Array<readonly [number, unknown]> = []
    const groupProbes: number[] = []
    const groupCensuses: number[] = []
    const pidSignals: Array<readonly [number, unknown]> = []
    let leaderAlive = true
    const ownership = createProcessOwnership({
      dataDir: dir,
      runId: "run-clamp",
      ctx: { platform: "darwin" },
      report: () => { },
      ops: {
        probePid: () => (leaderAlive ? "alive" : "dead"),
        probeGroup: (pgid) => {
          groupProbes.push(pgid)
          return "dead"
        },
        signalPid: (pid, signal) => {
          pidSignals.push([pid, signal])
          leaderAlive = false
        },
        signalGroup: (pgid, signal) => {
          groupSignals.push([pgid, signal])
        },
        listGroupMembers: async (pgid) => {
          groupCensuses.push(pgid)
          return []
        },
        listDescendants: async () => [],
        processIdentity: async () => undefined,
      },
    })
    const record = await ownership.recordOwnedProcess({
      harness: "devin",
      leaderPid: 4242,
      // 5555 is some other session's group — not provably the child's own.
      processGroupId: 5555,
      argv: ["engine"],
    })
    expect(record.processGroupId).toBeNull()

    const receipt = await ownership.reapOwnedProcess({ record }, { graceMs: 15, settleMs: 10 })
    expect(groupSignals).toEqual([])
    expect(groupProbes).toEqual([])
    expect(groupCensuses).toEqual([])
    expect(receipt.cleared).toBe(true)
  }, 10_000)

  // A forged or stale record file can still carry an unprovable group —
  // the reap-side gate refuses it too: `processGroupId` is armed only when
  // it equals the recorded leader pid.
  test("a store record whose group is not its leader pid never reaches signalGroup — the forged-group blast is closed", async () => {
    const dir = tmpdirFor()
    const groupSignals: Array<readonly [number, unknown]> = []
    const pidSignals: Array<readonly [number, unknown]> = []
    let leaderAlive = true
    const ownership = createProcessOwnership({
      dataDir: dir,
      runId: "run-forged",
      ctx: { platform: "darwin" },
      report: () => { },
      ops: {
        probePid: () => (leaderAlive ? "alive" : "dead"),
        signalPid: (pid, signal) => {
          pidSignals.push([pid, signal])
          leaderAlive = false
        },
        signalGroup: (pgid, signal) => {
          groupSignals.push([pgid, signal])
        },
        listGroupMembers: async () => [5555],
        listDescendants: async () => [],
      },
    })
    const record = recordFixture({ ownerRunId: "run-forged", processGroupId: 5555 })
    recordFile(dir, record)

    const receipt = await ownership.reapOwnedProcess({ record }, { graceMs: 15, settleMs: 10 })
    expect(groupSignals).toEqual([])
    expect(receipt.cleared).toBe(true)
  }, 10_000)

  // On win32 the identity probe is unprobeable — a live previous-run
  // leader must say so (distinct from `identity-mismatch`), and the seam
  // still refuses to signal it.
  test("a win32 previous-run record reports identity-unprobeable — never signalled, record dropped", async () => {
    const dir = tmpdirFor()
    const reports: OwnedProcessReport[] = []
    const pidSignals: Array<readonly [number, number | NodeJS.Signals]> = []
    const record = recordFixture({ processGroupId: null })
    const file = recordFile(dir, record)
    const ownership = createProcessOwnership({
      dataDir: dir,
      runId: "run-NEW",
      ctx: { platform: "win32" },
      report: (r) => reports.push(r),
      ops: {
        probePid: () => "alive",
        signalPid: (pid, signal) => {
          pidSignals.push([pid, signal])
        },
        signalGroup: () => {
          throw new Error("win32 has no group signals")
        },
        processIdentity: async () => undefined,
      },
    })

    const result = await ownership.reconcileOwnedProcesses()
    expect(result.reaped).toEqual([])
    expect(result.uncleared).toEqual([])
    expect(result.unverified).toEqual([{ file: "4242.json", record }])
    expect(reports).toEqual([
      expect.objectContaining({ kind: "unverified", leaderPid: 4242, detail: "identity-unprobeable" }),
    ])
    expect(pidSignals).toEqual([])
    expect(existsSync(file)).toBe(false)
  }, 10_000)
})

// U2 iteration 2: the durable record lands BEFORE the `ps` identity probe —
// a wedged or slow exec can neither keep a spawned leader unrecorded nor pin
// `close()` on the record promise. Identity fills in afterwards when the
// probe answers; a record without it stays fail-closed (reported, never
// signalled).
describe("process-ownership — durable record before identity probe (MH-46 U2)", () => {
  test("the durable record exists while the identity probe is still in flight, then fills in on its answer", async () => {
    const dir = tmpdirFor()
    let releaseIdentity: ((identity: ProcessIdentity | undefined) => void) | undefined
    const ownership = createProcessOwnership({
      dataDir: dir,
      runId: "run-durable",
      report: () => { },
      ops: {
        processIdentity: () =>
          new Promise<ProcessIdentity | undefined>((resolve) => {
            releaseIdentity = resolve
          }),
      },
    })
    const pending = ownership.recordOwnedProcess({
      harness: "devin",
      leaderPid: 4242,
      processGroupId: 4242,
      argv: ["engine"],
    })
    // The leader/group/host/argv record is durable while `ps` still has
    // not answered — on the old ordering this file did not exist yet.
    const file = join(ownership.storeDir, "4242.json")
    expect(existsSync(file)).toBe(true)
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      ownerRunId: "run-durable",
      harness: "devin",
      leaderPid: 4242,
      processGroupId: 4242,
      leaderStartedAt: null,
      leaderCommand: null,
      hostPid: process.pid,
    })
    // The op fires on a deferred microtask inside the seam — yield once so
    // it has armed the release latch before we answer it.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(releaseIdentity).toBeDefined()
    releaseIdentity?.({ startedAt: "Sun Oct 25 10:00:00 2026", command: "engine" })
    const record = await pending
    expect(record.leaderStartedAt).toBe("Sun Oct 25 10:00:00 2026")
    expect(record.leaderCommand).toBe("engine")
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      leaderStartedAt: "Sun Oct 25 10:00:00 2026",
      leaderCommand: "engine",
    })
  }, 10_000)

  test("a hung identity probe resolves to a null-identity record inside its bound — reconcile keeps it fail-closed, unverified and unsignalled", async () => {
    const dir = tmpdirFor()
    const reports: OwnedProcessReport[] = []
    const signals: Array<readonly [number, unknown]> = []
    const liveOps = {
      probePid: () => "alive" as const,
      probeGroup: () => "alive" as const,
      signalPid: (pid: number, signal: number | NodeJS.Signals) => {
        signals.push([pid, signal])
      },
      signalGroup: (pgid: number, signal: number | NodeJS.Signals) => {
        signals.push([pgid, signal])
      },
    }
    const recorder = createProcessOwnership({
      dataDir: dir,
      runId: "run-OLD",
      report: () => { },
      identityProbeMs: 20,
      ops: {
        ...liveOps,
        processIdentity: () => new Promise<ProcessIdentity | undefined>(() => { }),
      },
    })
    const record = await recorder.recordOwnedProcess({
      harness: "devin",
      leaderPid: 4242,
      processGroupId: 4242,
      argv: ["engine"],
    })
    expect(record.leaderStartedAt).toBeNull()
    expect(record.leaderCommand).toBeNull()

    // A later run sweeps the unproven record: the live identity can never
    // match a null stamp, so it is reported unverified and never signalled.
    const sweeper = createProcessOwnership({
      dataDir: dir,
      runId: "run-NEW",
      report: (r) => reports.push(r),
      identityProbeMs: 20,
      ops: {
        ...liveOps,
        processIdentity: async () => ({ startedAt: "real-start", command: "engine" }),
      },
    })
    const result = await sweeper.reconcileOwnedProcesses()
    expect(result.reaped).toEqual([])
    expect(result.uncleared).toEqual([])
    expect(result.unverified).toEqual([{ file: "4242.json", record }])
    expect(reports).toEqual([
      expect.objectContaining({ kind: "unverified", leaderPid: 4242, detail: "identity-mismatch" }),
    ])
    expect(signals).toEqual([])
    expect(existsSync(join(sweeper.storeDir, "4242.json"))).toBe(false)
  }, 10_000)

  test("the surface exposes no record-drop escape hatch — a record leaves only through a cleared reap or reconcile", async () => {
    const ownership = createProcessOwnership({ dataDir: tmpdirFor(), runId: "run-n1", report: () => { } })
    expect("dropOwnedProcess" in ownership).toBe(false)
  }, 10_000)
})
