import { afterEach, describe, expect, test } from "bun:test"
import { spawn } from "bun"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createProcessOwnership,
  PLUGIN_ID,
  type OwnedProcessRecord,
  type OwnedProcessReport,
  type ProcessOwnershipOps,
} from "../src/process-ownership"
import { probeProcess, probeProcessGroup, signalProcess, signalProcessGroup } from "../src/cross-os-platform"
import { until } from "./support/drive"

// ND-45: signal-handling scenario class. The product contract under audit is
// reconcile-from-durable-state: the host cannot observe HOW it died (SIGTERM
// grace ran or SIGKILL tore it down) — only the durable owned-process records
// and the live probes decide next-start behaviour. These tests pin the
// observable outcomes on both engine death modes and on durable intents left
// by an abruptly dead host.
const POSIX = process.platform !== "win32"

const dirs: string[] = []
const leaders: { pid: number; kill: (signal?: number | NodeJS.Signals) => void }[] = []

const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "nd45-signal-"))
  dirs.push(d)
  return d
}

const storeDirOf = (dataDir: string): string => join(dataDir, PLUGIN_ID, "owned-processes")

const recordFile = (
  dataDir: string,
  record: Partial<OwnedProcessRecord> & { leaderPid: number },
): string => {
  const storeDir = storeDirOf(dataDir)
  mkdirSync(storeDir, { recursive: true })
  const full: OwnedProcessRecord = {
    version: 1,
    ownerRunId: "previous-run",
    harness: "devin",
    processGroupId: record.leaderPid,
    leaderStartedAt: null,
    leaderCommand: null,
    argv: ["devin", "acp"],
    startedAt: "2026-11-10T00:00:00.000Z",
    hostPid: process.pid,
    hostGeneration: "previous-generation",
    ...record,
  }
  const path = join(storeDir, `${record.leaderPid}.json`)
  writeFileSync(path, JSON.stringify(full))
  return path
}

afterEach(async () => {
  for (const leader of leaders.splice(0)) {
    try {
      signalProcessGroup(leader.pid, "SIGKILL")
    } catch {}
    try {
      leader.kill("SIGKILL")
    } catch {}
  }
  for (const d of dirs.splice(0)) {
    for (const name of [d, join(d, PLUGIN_ID), storeDirOf(d)]) {
      try {
        chmodSync(name, 0o755)
      } catch {}
    }
    try {
      chmodSync(join(storeDirOf(d), "4000003.json"), 0o644)
    } catch {}
    rmSync(d, { recursive: true, force: true })
  }
  await Bun.sleep(25)
})

describe("next-start reconcile is signal-kind-agnostic — durable records decide", () => {
  test("identity-proven live engine of a dead host is reaped SIGTERM first, SIGKILL on survival (grace then escalation)", async () => {
    const dataDir = dir()
    recordFile(dataDir, {
      leaderPid: 4242,
      processGroupId: 4242,
      leaderStartedAt: "T0",
      leaderCommand: "/engines/devin acp",
      argv: ["devin", "acp"],
    })
    const signals: { target: number; signal: string | number; via: "pid" | "group" }[] = []
    let dead = false
    const ops: Partial<ProcessOwnershipOps> = {
      probePid: () => (dead ? "dead" : "alive"),
      probeGroup: () => (dead ? "dead" : "alive"),
      signalPid: (pid, signal) => {
        signals.push({ target: pid, signal, via: "pid" })
        if (signal === "SIGKILL") dead = true
      },
      signalGroup: (pgid, signal) => {
        signals.push({ target: pgid, signal, via: "group" })
        if (signal === "SIGKILL") dead = true
      },
      listGroupMembers: async () => [4242],
      processIdentity: async () => ({ startedAt: "T0", command: "/engines/devin acp" }),
    }
    const ownership = createProcessOwnership({ dataDir, runId: "current-run", ops })
    const result = await ownership.reconcileOwnedProcesses()

    expect(result.unverified).toEqual([])
    expect(result.reaped.map((r) => r.leaderPid)).toEqual([4242])
    expect(existsSync(join(storeDirOf(dataDir), "4242.json"))).toBe(false)
    const order = signals.map((s) => s.signal)
    expect(order[0]).toBe("SIGTERM")
    expect(order[order.length - 1]).toBe("SIGKILL")
    expect(signals.every((s) => s.target === 4242)).toBe(true)
  })

  test("identity-proven engine that exits on SIGTERM is reaped without any SIGKILL", async () => {
    const dataDir = dir()
    recordFile(dataDir, {
      leaderPid: 4343,
      processGroupId: 4343,
      leaderStartedAt: "T0",
      leaderCommand: "/engines/devin acp",
      argv: ["devin", "acp"],
    })
    const signals: (string | number)[] = []
    const ops: Partial<ProcessOwnershipOps> = {
      probePid: () => "dead",
      probeGroup: () => (signals.length === 0 ? "alive" : "dead"),
      signalPid: (_pid, signal) => {
        signals.push(signal)
      },
      signalGroup: (_pgid, signal) => {
        signals.push(signal)
      },
      listGroupMembers: async () => [4343],
      processIdentity: async () => ({ startedAt: "T0", command: "/engines/devin acp" }),
    }
    const ownership = createProcessOwnership({ dataDir, runId: "current-run", ops })
    const result = await ownership.reconcileOwnedProcesses()

    expect(result.reaped.map((r) => r.leaderPid)).toEqual([4343])
    expect(signals.length).toBeGreaterThan(0)
    expect(signals.every((s) => s === "SIGTERM")).toBe(true)
  })
})

describe("engine death modes through real POSIX probes", () => {
  test.skipIf(!POSIX)("SIGTERM'd detached tree reconciles signal-free: dead leader + dead group is a cleared receipt", async () => {
    const dataDir = dir()
    const proc = spawn([process.execPath, "-e", "setInterval(() => {}, 1e3)"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      detached: true,
    })
    leaders.push(proc)
    recordFile(dataDir, { leaderPid: proc.pid, processGroupId: proc.pid })
    signalProcessGroup(proc.pid, "SIGTERM")
    await until(() => probeProcess(proc.pid) === "dead" && probeProcessGroup(proc.pid) === "dead")

    const reports: OwnedProcessReport[] = []
    const signalled: unknown[] = []
    const ownership = createProcessOwnership({
      dataDir,
      runId: "current-run",
      report: (r) => reports.push(r),
      ops: {
        signalPid: (pid, signal) => {
          signalled.push([pid, signal])
          signalProcess(pid, signal)
        },
        signalGroup: (pgid, signal) => {
          signalled.push([pgid, signal])
          signalProcessGroup(pgid, signal)
        },
      },
    })
    const result = await ownership.reconcileOwnedProcesses()

    expect(result.reaped.map((r) => r.leaderPid)).toEqual([proc.pid])
    expect(result.unverified).toEqual([])
    expect(signalled).toEqual([])
    expect(reports).toEqual([])
    expect(existsSync(join(storeDirOf(dataDir), `${proc.pid}.json`))).toBe(false)
  })

  test.skipIf(!POSIX)("SIGKILL'd leader with a TERM-immune orphan group is reported unverified — never signalled, durable receipt dropped (fail-closed by design)", async () => {
    const dataDir = dir()
    const gcFile = join(dataDir, "grandchild.pid")
    const proc = spawn(
      [
        process.execPath,
        "-e",
        `const c=Bun.spawn([process.execPath,"-e","process.on('SIGTERM',()=>{});setInterval(()=>{},1e3)"],{stdin:"ignore",stdout:"ignore",stderr:"ignore"});Bun.write(process.env.GC_PID_FILE,String(c.pid));setInterval(()=>{},1e3)`,
      ],
      {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        detached: true,
        env: { ...process.env, GC_PID_FILE: gcFile },
      },
    )
    leaders.push(proc)
    await until(() => existsSync(gcFile))
    const gcPid = Number(readFileSync(gcFile, "utf8").trim())
    expect(Number.isSafeInteger(gcPid)).toBe(true)

    proc.kill("SIGKILL")
    await until(() => probeProcess(proc.pid) === "dead")
    expect(probeProcessGroup(proc.pid)).toBe("alive")

    const path = recordFile(dataDir, { leaderPid: proc.pid, processGroupId: proc.pid })
    const reports: OwnedProcessReport[] = []
    const signalled: unknown[] = []
    const ownership = createProcessOwnership({
      dataDir,
      runId: "current-run",
      report: (r) => reports.push(r),
      ops: {
        signalPid: (pid, signal) => {
          signalled.push([pid, signal])
          signalProcess(pid, signal)
        },
        signalGroup: (pgid, signal) => {
          signalled.push([pgid, signal])
          signalProcessGroup(pgid, signal)
        },
      },
    })
    const result = await ownership.reconcileOwnedProcesses()

    // A dead leader has no live probe to prove identity against — the seam
    // refuses the group signal rather than guess, reports unverified, and
    // drops the receipt. The orphan group keeps running: that leak is the
    // designed cost of never signalling from an unproven record.
    expect(result.unverified).toHaveLength(1)
    expect(result.unverified[0]!.record?.leaderPid).toBe(proc.pid)
    expect(result.reaped).toEqual([])
    expect(signalled).toEqual([])
    expect(reports.some((r) => r.kind === "unverified" && r.detail === "identity-mismatch")).toBe(true)
    expect(probeProcessGroup(proc.pid)).toBe("alive")
    expect(probeProcess(gcPid)).toBe("alive")
    expect(existsSync(path)).toBe(false)

    signalProcessGroup(proc.pid, "SIGKILL")
    await until(() => probeProcessGroup(proc.pid) === "dead")
  })
})

describe("durable intents left by an abruptly dead host", () => {
  test("a record torn mid-write reconciles as malformed — dropped, never signalled", async () => {
    const dataDir = dir()
    const storeDir = storeDirOf(dataDir)
    mkdirSync(storeDir, { recursive: true })
    const torn = join(storeDir, "7777.json")
    writeFileSync(torn, '{"version":1,"ownerRunId":"previous-')
    const wrongShape = join(storeDir, "7778.json")
    writeFileSync(wrongShape, JSON.stringify({ version: 2, ownerRunId: "previous-run" }))

    const reports: OwnedProcessReport[] = []
    const signalled: unknown[] = []
    const ownership = createProcessOwnership({
      dataDir,
      runId: "current-run",
      report: (r) => reports.push(r),
      ops: {
        probePid: () => "alive",
        probeGroup: () => "alive",
        signalPid: (pid, signal) => {
          signalled.push([pid, signal])
        },
        signalGroup: (pgid, signal) => {
          signalled.push([pgid, signal])
        },
      },
    })
    const result = await ownership.reconcileOwnedProcesses()

    expect(result.unverified).toHaveLength(2)
    expect(result.reaped).toEqual([])
    expect(signalled).toEqual([])
    expect(reports.every((r) => r.kind === "unverified" && r.detail === "malformed-record")).toBe(true)
    expect(existsSync(torn)).toBe(false)
    expect(existsSync(wrongShape)).toBe(false)
  })

  // A receipt that vanishes between readdir and readFileSync is ENOENT —
  // gone, not unreadable. It must report malformed-record and be swept like
  // any unconsumable litter, while a genuinely refused read (EACCES via
  // chmod 0) keeps its receipt as record-unreadable for the next sweep.
  // The dangling symlink is the deterministic ENOENT injection at the real
  // seam: readdir lists the link, readFileSync follows it and is refused.
  test.skipIf(!POSIX)("a vanished record drops as malformed while a refused read is retained — ENOENT is not record-unreadable", async () => {
    const dataDir = dir()
    const unreadable = recordFile(dataDir, { leaderPid: 4_000_003 })
    chmodSync(unreadable, 0)
    const vanished = join(storeDirOf(dataDir), "4000005.json")
    symlinkSync(join(dataDir, "absent-target"), vanished)

    const reports: OwnedProcessReport[] = []
    const ownership = createProcessOwnership({
      dataDir,
      runId: "current-run",
      report: (r) => reports.push(r),
      ops: { probePid: () => "dead", probeGroup: () => "dead" },
    })
    try {
      const result = await ownership.reconcileOwnedProcesses()

      expect(result.unverified).toHaveLength(2)
      expect(reports.some((r) => r.kind === "unverified" && r.detail === "record-unreadable")).toBe(true)
      expect(reports.some((r) => r.kind === "unverified" && r.detail === "malformed-record")).toBe(true)
      expect(existsSync(unreadable)).toBe(true)
      expect(lstatSync(vanished, { throwIfNoEntry: false })).toBeUndefined()
    } finally {
      chmodSync(unreadable, 0o644)
    }
  })

  test("recordOwnedProcess lands the durable receipt before a wedged identity probe can pin it", async () => {
    const dataDir = dir()
    const ownership = createProcessOwnership({
      dataDir,
      identityProbeMs: 50,
      ops: { processIdentity: () => new Promise(() => {}) },
    })
    const record = await ownership.recordOwnedProcess({
      harness: "devin",
      leaderPid: 4_000_000,
      processGroupId: 4_000_000,
      argv: ["devin", "acp"],
    })

    expect(record.leaderStartedAt).toBeNull()
    expect(record.leaderCommand).toBeNull()
    const onDisk = JSON.parse(readFileSync(join(ownership.storeDir, "4000000.json"), "utf8")) as Record<string, unknown>
    expect(onDisk.leaderPid).toBe(4_000_000)
    expect(onDisk.ownerRunId).toBe(ownership.runId)
    expect(onDisk.hostPid).toBe(process.pid)
  })
})
