import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Acp, devinDialect } from "../src/acp"
import {
  createProcessOwnership,
  PLUGIN_ID,
  type OwnedProcessHandle,
  type OwnedProcessRecord,
  type OwnedProcessReport,
  type ProcessOwnership,
  type ProcessOwnershipOps,
} from "../src/process-ownership"
import { probeProcess } from "../src/cross-os-platform"
import { until } from "./support/drive"

// ND-45: OS-level resource-exhaustion scenario class. What the product must
// observably do when the OS refuses a durable write, a record read, or a
// process probe: surface a named errno, keep every durable intent the refusal
// could not consume, and never orphan a spawned child on the fallback path.
const POSIX = process.platform !== "win32"
const FAKE = new URL("./fake-acp.ts", import.meta.url).pathname

const dirs: string[] = []
const clients: Acp[] = []

const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "nd45-osres-"))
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
  for (const acp of clients.splice(0)) {
    await acp.close().catch(() => {})
  }
  for (const d of dirs.splice(0)) {
    for (const name of [d, join(d, PLUGIN_ID), storeDirOf(d)]) {
      try {
        chmodSync(name, 0o755)
      } catch {}
    }
    const storeDir = storeDirOf(d)
    if (existsSync(storeDir)) {
      for (const file of [join(storeDir, "4000003.json"), join(storeDir, "4000004.json")]) {
        try {
          chmodSync(file, 0o644)
        } catch {}
      }
    }
    rmSync(d, { recursive: true, force: true })
  }
})

describe("refused durable writes", () => {
  test("recordOwnedProcess on an unwritable store rejects with a named errno and leaves no partial record", async () => {
    if (!POSIX) return
    const dataDir = dir()
    chmodSync(dataDir, 0o555)
    const ownership = createProcessOwnership({ dataDir })
    const failure = await ownership
      .recordOwnedProcess({ harness: "devin", leaderPid: 12345, processGroupId: 12345, argv: ["devin", "acp"] })
      .then(
        () => null,
        (error: unknown) => error,
      )
    chmodSync(dataDir, 0o755)

    expect(failure).toBeInstanceOf(Error)
    expect((failure as NodeJS.ErrnoException).code).toBe("EACCES")
    expect(existsSync(join(dataDir, PLUGIN_ID))).toBe(false)
  })

  test("Acp.spawn survives a refused record write: stderr evidence is emitted and close() still reaps the child via the in-memory record", async () => {
    if (!POSIX) return
    const dataDir = dir()
    chmodSync(dataDir, 0o555)
    const inner = createProcessOwnership({ dataDir })
    const reaped: OwnedProcessHandle[] = []
    const ownership: ProcessOwnership = {
      ...inner,
      reapOwnedProcess: (handle, opts) => {
        reaped.push(handle)
        return inner.reapOwnedProcess(handle, opts)
      },
    }
    const errors: string[] = []
    const originalError = console.error
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "))
    }
    try {
      const acp = await Acp.spawn({
        argv: [FAKE, "acp"],
        cwd: process.cwd(),
        autoApprove: false,
        requestTimeoutMs: 5_000,
        env: {},
        dialect: devinDialect,
        ownership,
      })
      clients.push(acp)

      expect(errors.some((line) => line.includes("owned-process-record"))).toBe(true)
      const session = await acp.newSession(process.cwd())
      const outcome = await acp.prompt(session.sessionId, "still working")
      expect(outcome.stopReason).toBe("end_turn")
    } finally {
      console.error = originalError
      chmodSync(dataDir, 0o755)
    }

    await clients.splice(0).reduce((chain, acp) => chain.then(() => acp.close().catch(() => {})), Promise.resolve())
    expect(reaped).toHaveLength(1)
    const leaderPid = reaped[0]!.record.leaderPid
    expect(leaderPid).toBeGreaterThan(1)
    await until(() => probeProcess(leaderPid) === "dead")
  })
})

describe("refused probes and reads during reconcile", () => {
  test("EMFILE on the live probes aborts the sweep as reconcile-failed — never thrown, every record retained for the next run", async () => {
    const dataDir = dir()
    recordFile(dataDir, { leaderPid: 4_000_001 })
    recordFile(dataDir, { leaderPid: 4_000_002 })
    let refuse = true
    const emfile = Object.assign(new Error("uv_spawn: too many open files"), { code: "EMFILE" })
    const reports: OwnedProcessReport[] = []
    const ops: Partial<ProcessOwnershipOps> = {
      probePid: () => {
        if (refuse) throw emfile
        return "dead"
      },
      probeGroup: () => {
        if (refuse) throw emfile
        return "dead"
      },
    }
    const ownership = createProcessOwnership({
      dataDir,
      runId: "current-run",
      report: (r) => reports.push(r),
      ops,
    })

    const result = await ownership.reconcileOwnedProcesses()
    expect(result.reaped).toEqual([])
    expect(result.unverified).toEqual([])
    expect(result.uncleared).toEqual([])
    expect(reports).toEqual([expect.objectContaining({ kind: "unverified", detail: "reconcile-failed" })])
    expect(existsSync(join(storeDirOf(dataDir), "4000001.json"))).toBe(true)
    expect(existsSync(join(storeDirOf(dataDir), "4000002.json"))).toBe(true)

    refuse = false
    const retry = await ownership.reconcileOwnedProcesses()
    expect(retry.reaped.map((r) => r.leaderPid).sort()).toEqual([4_000_001, 4_000_002])
    expect(existsSync(join(storeDirOf(dataDir), "4000001.json"))).toBe(false)
  })

  test("an EACCES-refused record read keeps the durable receipt for the next sweep — a refused read is not a malformed record", async () => {
    if (!POSIX) return
    const dataDir = dir()
    const unreadable = recordFile(dataDir, { leaderPid: 4_000_003 })
    const garbage = join(storeDirOf(dataDir), "4000004.json")
    writeFileSync(garbage, "{not json")
    chmodSync(unreadable, 0)
    const reports: OwnedProcessReport[] = []
    const ownership = createProcessOwnership({
      dataDir,
      runId: "current-run",
      report: (r) => reports.push(r),
      ops: { probePid: () => "dead", probeGroup: () => "dead" },
    })
    try {
      const result = await ownership.reconcileOwnedProcesses()

      // The refused read must retain the receipt (the engine may still run);
      // the torn-but-readable record is genuinely malformed and dropped.
      expect(existsSync(unreadable)).toBe(true)
      expect(existsSync(garbage)).toBe(false)
      expect(result.unverified).toHaveLength(2)
      expect(
        reports.some((r) => r.kind === "unverified" && r.detail === "record-unreadable" && r.leaderPid === null),
      ).toBe(true)
      expect(
        reports.some((r) => r.kind === "unverified" && r.detail === "malformed-record"),
      ).toBe(true)
    } finally {
      chmodSync(unreadable, 0o644)
    }
  })
})
