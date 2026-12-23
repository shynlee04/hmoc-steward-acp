// Process ownership (MH-46): the single ownership seam for foreign ACP
// engine process trees.
//
// A spawn that records its owner here owns the WHOLE foreign tree, not the
// leader: POSIX engines are spawned detached so the leader heads its own
// process group (`processGroupId === leaderPid`) and grandchildren inherit
// it — group membership survives the leader's exit, so a reparented orphan
// is still provably ours. Win32 carries `processGroupId: null` and reaps
// the taskkill /T tree rooted at the leader.
//
// Every reap runs through `terminateSubprocess` in the cross-OS seam; this
// module owns the durable record store
// (`<data>/<pluginId>/owned-processes/<leaderPid>.json`), the
// identity-gated reconcile of previous-run records, and the report sink.
// Invariants:
// - Nothing is ever signalled from a reused-pid guess: restored records
//   must prove `leaderStartedAt` + `leaderCommand` against the live probe
//   before a signal; a mismatch is reported `unverified`, never signalled.
// - A reap that cannot verify the tree reports it — `cleared:false` is
//   data, not an exception, and a second reap of a dead group is
//   signal-free success.
// - No host-wide cleaner: the only pids this seam ever touches are the
//   ones it recorded.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import {
  isWindowsPlatform,
  listProcessGroupMembers,
  pathFor,
  probeProcess,
  probeProcessGroup,
  probeProcessIdentity,
  resolveCrossOsEnv,
  resolveOsDirs,
  signalProcess,
  signalProcessGroup,
  terminateSubprocess,
} from "./cross-os-platform"
import type {
  CrossOsEnv,
  ProcessIdentity,
  ProcessProbe,
  ProcessReapReceipt,
  SubprocessHandle,
} from "./cross-os-platform"
import type {
  LEGACY_PLUGIN_ID as CORE_LEGACY_PLUGIN_ID,
  PLUGIN_ID as CORE_PLUGIN_ID,
} from "./core/permission-anchors"
import { asPlainRecord } from "./protocol/plain-record"

// Literal form preserved for REQ-REL-01 source-text check in test/installer-independence.test.ts;
// compile-time locked to src/core/permission-anchors.ts via satisfies.
export const LEGACY_PLUGIN_ID = "hivemind-steward-oc-devin" satisfies typeof CORE_LEGACY_PLUGIN_ID
export const PLUGIN_ID = "hmoc-steward-acp" satisfies typeof CORE_PLUGIN_ID

export interface OwnedProcessRecord {
  readonly version: 1
  readonly ownerRunId: string
  readonly harness: string
  readonly leaderPid: number
  readonly processGroupId: number | null
  readonly leaderStartedAt: string | null
  readonly leaderCommand: string | null
  readonly argv: readonly string[]
  readonly startedAt: string
  // Host process that minted the record. A live foreign hostPid means a
  // concurrent run still owns this engine — reconcile must not touch it.
  readonly hostPid?: number
  // The minting host PROCESS generation. Stable across an in-process plugin
  // re-setup (which mints a fresh `runId` but not a new process), fresh after
  // a real restart. A same-hostPid record carrying OUR generation belongs to
  // a live sibling generation still draining its admitted turn — never an
  // orphan; a mismatch is a restarted host whose pid was reused, so the
  // record stays a reapable previous-run orphan.
  readonly hostGeneration?: string
}

export interface OwnedProcessHandle {
  readonly record: OwnedProcessRecord
  readonly proc?: SubprocessHandle
}

export interface OwnedProcessReapReport {
  readonly kind: "reap"
  readonly source: "close" | "reconcile"
  readonly harness: string
  readonly leaderPid: number
  readonly processGroupId: number | null
  readonly receipt: ProcessReapReceipt
}
export interface OwnedProcessUnverifiedReport {
  readonly kind: "unverified"
  readonly source: "reconcile"
  readonly harness: string | null
  readonly leaderPid: number | null
  readonly processGroupId: number | null
  readonly detail: string
}
export type OwnedProcessReport = OwnedProcessReapReport | OwnedProcessUnverifiedReport

export interface ProcessOwnershipOps {
  readonly probePid: (pid: number) => ProcessProbe
  readonly probeGroup: (pgid: number) => ProcessProbe
  readonly signalPid: (pid: number, signal: number | NodeJS.Signals) => void
  readonly signalGroup: (pgid: number, signal: number | NodeJS.Signals) => void
  readonly listGroupMembers: (pgid: number) => Promise<readonly number[]>
  readonly listDescendants?: (pid: number) => Promise<readonly number[]>
  readonly processIdentity: (pid: number) => Promise<ProcessIdentity | undefined>
  readonly runTaskkill?: (argv: readonly string[]) => Promise<unknown>
}

export interface ProcessOwnershipPorts {
  readonly ctx?: Partial<CrossOsEnv>
  // Explicit store root for fixtures; defaults to resolveOsDirs(ctx).data.
  readonly dataDir?: string
  readonly pluginId?: string
  readonly runId?: string
  readonly report?: (report: OwnedProcessReport) => void
  // Hard bound on the identity probe — a wedged `ps` or injected op settles
  // unproven instead of pinning the record write or close() on it.
  readonly identityProbeMs?: number
  readonly ops?: Partial<ProcessOwnershipOps>
}

export interface ReapOptions {
  readonly graceMs?: number
  readonly stageMs?: number
  readonly settleMs?: number
  readonly source?: "close" | "reconcile"
}

export interface OwnedProcessReconcileResult {
  // Records whose group/leader probes proved gone, or whose identity-proven
  // reap cleared — the record file is removed only for these.
  readonly reaped: readonly OwnedProcessRecord[]
  // Identity-proven records whose reap still did not clear — survivors or
  // an unobserved tree; kept on disk for the next run's retry.
  readonly uncleared: readonly OwnedProcessRecord[]
  // Records the seam refused to signal — malformed, or identity could not
  // be proven against the live probe (reused pid is a stranger's process).
  readonly unverified: readonly { readonly file: string; readonly record: OwnedProcessRecord | null }[]
}

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string")

const asOwnedRecord = (raw: unknown): OwnedProcessRecord | undefined => {
  const r = asPlainRecord(raw)
  if (r === undefined) return undefined
  if (r.version !== 1) return undefined
  if (typeof r.ownerRunId !== "string" || r.ownerRunId === "") return undefined
  if (typeof r.harness !== "string" || r.harness === "") return undefined
  if (typeof r.leaderPid !== "number" || !Number.isSafeInteger(r.leaderPid) || r.leaderPid <= 1) return undefined
  if (r.processGroupId !== null &&
    (typeof r.processGroupId !== "number" || !Number.isSafeInteger(r.processGroupId) || r.processGroupId <= 1)) {
    return undefined
  }
  if (r.leaderStartedAt !== null && typeof r.leaderStartedAt !== "string") return undefined
  if (r.leaderCommand !== null && typeof r.leaderCommand !== "string") return undefined
  const argv = r.argv
  if (!isStringArray(argv)) return undefined
  if (typeof r.startedAt !== "string") return undefined
  const hostPid = r.hostPid
  if (hostPid !== undefined && (typeof hostPid !== "number" || !Number.isSafeInteger(hostPid) || hostPid <= 1)) return undefined
  const hostGeneration = r.hostGeneration
  if (hostGeneration !== undefined && (typeof hostGeneration !== "string" || hostGeneration === "")) return undefined
  return {
    version: 1,
    ownerRunId: r.ownerRunId,
    harness: r.harness,
    leaderPid: r.leaderPid,
    processGroupId: r.processGroupId,
    leaderStartedAt: r.leaderStartedAt,
    leaderCommand: r.leaderCommand,
    argv,
    startedAt: r.startedAt,
    hostPid,
    hostGeneration,
  }
}

// A record-only handle: the pid is the recorded leader's, `exited`
// resolves once every probe says gone (bounded poll, self-capping so a
// stubborn group never leaks the watcher). `kill` re-probes the leader
// before any raw-pid signal — a dead or reused leader is never signalled.
const synthesizeHandle = (
  record: OwnedProcessRecord,
  probePid: (pid: number) => ProcessProbe,
  probeGroup: (pgid: number) => ProcessProbe,
  signalPid: (pid: number, signal: number | NodeJS.Signals) => void,
): SubprocessHandle => ({
  pid: record.leaderPid,
  exited: new Promise<number>((resolve) => {
    let ticks = 0
    const tick = () => {
      ticks += 1
      const leaderDead = probePid(record.leaderPid) === "dead"
      const groupDead = record.processGroupId === null || probeGroup(record.processGroupId) === "dead"
      if ((leaderDead && groupDead) || ticks > 2_400) {
        resolve(0)
        return
      }
      const timer = setTimeout(tick, 25)
      timer.unref?.()
    }
    tick()
  }),
  kill: (signal) => {
    if (probePid(record.leaderPid) !== "dead") signalPid(record.leaderPid, signal ?? "SIGTERM")
  },
})

export interface ProcessOwnership {
  readonly storeDir: string
  readonly runId: string
  recordOwnedProcess(input: {
    readonly harness: string
    readonly leaderPid: number
    readonly processGroupId: number | null
    readonly argv: readonly string[]
  }): Promise<OwnedProcessRecord>
  reapOwnedProcess(handle: OwnedProcessHandle, opts?: ReapOptions): Promise<ProcessReapReceipt>
  reconcileOwnedProcesses(): Promise<OwnedProcessReconcileResult>
}

// Identity is best-effort evidence for a LATER run's reconcile — never
// something a live record/close may block on. A wedged probe settles
// unproven inside this bound and the record stays fail-closed.
const IDENTITY_PROBE_TIMEOUT_MS = 5_000

// Errnos meaning "the entry exists but this read was refused" — permission
// and transient-OS refusals keep the receipt for the next sweep. ENOENT is
// absent deliberately: a record that vanished between readdir and read is
// gone, not unreadable, and follows the malformed path where rmSync is a
// no-op on an already-absent file.
const READ_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "EACCES",
  "EPERM",
  "EMFILE",
  "ENFILE",
  "ENOSPC",
  "EAGAIN",
  "EBUSY",
  "EIO",
])

// The host PROCESS generation. Memoized and dual-mirrored on `globalThis`
// across both current and legacy symbols so an in-process plugin re-setup
// (including upgrade old -> new or rollback new -> 5c06069a) keeps the SAME
// generation, while a real restart (including one that reuses this host pid)
// gets a fresh one. This is the discriminator between a live sibling
// generation's records and a previous run's orphans.
const HOST_GENERATION_KEY = Symbol.for(`${PLUGIN_ID}.host-generation`)
const LEGACY_HOST_GENERATION_KEY = Symbol.for(`${LEGACY_PLUGIN_ID}.host-generation`)
const hostGeneration = (): string => {
  const current = Reflect.get(globalThis, HOST_GENERATION_KEY)
  const legacy = Reflect.get(globalThis, LEGACY_HOST_GENERATION_KEY)
  const resolved =
    typeof current === "string" && current !== ""
      ? current
      : typeof legacy === "string" && legacy !== ""
        ? legacy
        : randomUUID()
  if (current !== resolved) Reflect.set(globalThis, HOST_GENERATION_KEY, resolved)
  if (legacy !== resolved) Reflect.set(globalThis, LEGACY_HOST_GENERATION_KEY, resolved)
  return resolved
}

export const createProcessOwnership = (ports: ProcessOwnershipPorts = {}): ProcessOwnership => {
  const pluginId = ports.pluginId ?? PLUGIN_ID
  const runId = ports.runId ?? randomUUID()
  const ctx = resolveCrossOsEnv(ports.ctx)
  const baseDataDir = ports.dataDir ?? resolveOsDirs(ctx).data
  // Preserve real host-POSIX scratch dirs when tests simulate win32 ctx on POSIX.
  const storePath =
    isWindowsPlatform(ctx.platform) &&
    (ports.dataDir === undefined || !baseDataDir.startsWith("/") || baseDataDir.includes("\\"))
      ? pathFor("win32")
      : pathFor("posix")
  const storeDir = storePath.join(baseDataDir, pluginId, "owned-processes")
  const ops: ProcessOwnershipOps = {
    probePid: ports.ops?.probePid ?? probeProcess,
    probeGroup: ports.ops?.probeGroup ?? probeProcessGroup,
    signalPid: ports.ops?.signalPid ?? signalProcess,
    signalGroup: ports.ops?.signalGroup ?? signalProcessGroup,
    listGroupMembers: ports.ops?.listGroupMembers ?? listProcessGroupMembers,
    listDescendants: ports.ops?.listDescendants,
    processIdentity: ports.ops?.processIdentity ?? ((pid) => probeProcessIdentity(pid, ctx.env, ctx.platform)),
    runTaskkill: ports.ops?.runTaskkill,
  }
  const report =
    ports.report ??
    ((r: OwnedProcessReport) => {
      // Default-visible, attributable (CS-DBG-01): an uncleared reap or an
      // unsignallable record is operator-actionable, never silent. The
      // marker literals are the ticket's canonical grep handles.
      const marker = { reap: "owned-process-reap", unverified: "owned-process-unverified" }[r.kind]
      console.error(`[${pluginId}] ${marker}: ${JSON.stringify(r)}`)
    })
  const recordPath = (leaderPid: number) => storePath.join(storeDir, `${leaderPid}.json`)

  const identityProbeMs = ports.identityProbeMs ?? IDENTITY_PROBE_TIMEOUT_MS
  const probeIdentity = (pid: number): Promise<ProcessIdentity | undefined> =>
    Promise.race([
      Promise.resolve()
        .then(() => ops.processIdentity(pid))
        .catch(() => undefined),
      new Promise<undefined>((resolve) => {
        const timer = setTimeout(() => resolve(undefined), identityProbeMs)
        timer.unref?.()
      }),
    ])

  const reapOwnedProcess: ProcessOwnership["reapOwnedProcess"] = async (handle, opts = {}) => {
    const { record, proc } = handle
    const target = proc ?? synthesizeHandle(record, ops.probePid, ops.probeGroup, ops.signalPid)
    const receipt = await terminateSubprocess(target, {
      graceMs: opts.graceMs,
      stageMs: opts.stageMs,
      settleMs: opts.settleMs,
      ctx,
      // A group signal is armed only for the child's OWN detached group —
      // pgid === leader pid is the provable shape. Null (win32 trees,
      // non-detached children) and any foreign claim both degrade to the
      // census path, so no call site can aim a signal at a shared group.
      processGroupId: record.processGroupId === record.leaderPid ? record.processGroupId : undefined,
      probePid: ops.probePid,
      probeGroup: ops.probeGroup,
      signalPid: ops.signalPid,
      signalGroup: ops.signalGroup,
      listGroupMembers: ops.listGroupMembers,
      listDescendants: ops.listDescendants,
      runTaskkill: ops.runTaskkill,
    })
    if (receipt.cleared) {
      rmSync(recordPath(record.leaderPid), { force: true, recursive: true })
    } else {
      report({
        kind: "reap",
        source: opts.source ?? "close",
        harness: record.harness,
        leaderPid: record.leaderPid,
        processGroupId: record.processGroupId,
        receipt,
      })
    }
    return receipt
  }

  const sweep = async (): Promise<OwnedProcessReconcileResult> => {
    const reaped: OwnedProcessRecord[] = []
    const uncleared: OwnedProcessRecord[] = []
    const unverified: { file: string; record: OwnedProcessRecord | null }[] = []
    const result = { reaped, uncleared, unverified }
    if (!existsSync(storeDir)) return result
    for (const file of readdirSync(storeDir)) {
      if (!file.endsWith(".json")) continue
      const path = storePath.join(storeDir, file)
      let record: OwnedProcessRecord | null = null
      try {
        record = asOwnedRecord(JSON.parse(readFileSync(path, "utf8"))) ?? null
      } catch (error) {
        if (
          error !== null &&
          typeof error === "object" &&
          "code" in error &&
          typeof error.code === "string" &&
          READ_REFUSAL_CODES.has(error.code)
        ) {
          // A refused READ (EACCES, EMFILE, …) is not a malformed record:
          // the receipt may describe a live engine, so it survives for the
          // next sweep instead of being dropped unread.
          unverifiedPush(result.unverified, file, null, "record-unreadable")
          continue
        }
        record = null
      }
      if (record === null) {
        unverifiedPush(result.unverified, file, null, "malformed-record")
        rmSync(path, { force: true, recursive: true })
        continue
      }
      if (record.ownerRunId === runId) continue // same-run records are live-managed by their owner
      // A record stamped by another live host belongs to that concurrent
      // run — sweeping it would reap a stranger's live engine.
      if (
        record.hostPid !== undefined &&
        record.hostPid !== process.pid &&
        ops.probePid(record.hostPid) === "alive"
      ) continue
      const leaderDead = ops.probePid(record.leaderPid) === "dead"
      const groupDead = record.processGroupId === null || ops.probeGroup(record.processGroupId) === "dead"
      if (leaderDead && groupDead) {
        // Already gone — ESRCH is a cleared receipt, never a signal.
        rmSync(path, { force: true, recursive: true })
        result.reaped.push(record)
        continue
      }
      const identity = await probeIdentity(record.leaderPid)
      const proven =
        identity !== undefined &&
        identity.startedAt === record.leaderStartedAt &&
        identity.command === record.leaderCommand
      if (!proven) {
        unverifiedPush(
          result.unverified,
          file,
          record,
          identity === undefined && isWindowsPlatform(ctx.platform) ? "identity-unprobeable" : "identity-mismatch",
        )
        rmSync(path, { force: true, recursive: true })
        continue
      }
      // A PROVEN live engine minted by this host process belongs to a
      // generation that is either current (spared above by runId) or a live
      // sibling still draining its admitted turn: the retiring owner reaps
      // its OWN engine on settlement, so a newer generation must not steal
      // it. A generation mismatch means a restarted host reused this pid —
      // the record stays a genuine previous-run orphan and is reaped below.
      // An unproven identity never reaches here (fail-closed drop above).
      if (record.hostPid === process.pid && record.hostGeneration === hostGeneration()) continue
      const receipt = await reapOwnedProcess({ record }, { source: "reconcile" })
      if (receipt.cleared) result.reaped.push(record)
      else result.uncleared.push(record)
    }
    return result

    function unverifiedPush(
      sink: { file: string; record: OwnedProcessRecord | null }[],
      file: string,
      record: OwnedProcessRecord | null,
      detail: string,
    ) {
      sink.push({ file, record })
      report({
        kind: "unverified",
        source: "reconcile",
        harness: record?.harness ?? null,
        leaderPid: record?.leaderPid ?? null,
        processGroupId: record?.processGroupId ?? null,
        detail,
      })
    }
  }

  // Concurrent callers (plugin startup, first owned spawn) join the same
  // in-flight sweep; once it settles the next call sweeps fresh — a restart
  // or reload must be able to re-sweep.
  let reconcileInFlight: Promise<OwnedProcessReconcileResult> | undefined
  const reconcileOwnedProcesses: ProcessOwnership["reconcileOwnedProcesses"] = () =>
    (reconcileInFlight ??= sweep()
      // A sweep that cannot even run is reported, never thrown — callers
      // fire-and-forget at plugin startup and first owned spawn.
      .catch(() => {
        report({
          kind: "unverified",
          source: "reconcile",
          harness: null,
          leaderPid: null,
          processGroupId: null,
          detail: "reconcile-failed",
        })
        return { reaped: [], uncleared: [], unverified: [] }
      })
      .finally(() => {
        reconcileInFlight = undefined
      }))

  // Reconcile runs once per process, at the first owned spawn — the
  // abrupt-exit records it sweeps can only come from a previous run.
  let reconcileKicked = false
  const kickReconcile = () => {
    if (reconcileKicked) return
    reconcileKicked = true
    void reconcileOwnedProcesses()
  }

  return {
    storeDir,
    runId,
    recordOwnedProcess: async (input) => {
      kickReconcile()
      const record: OwnedProcessRecord = {
        version: 1,
        ownerRunId: runId,
        harness: input.harness,
        leaderPid: input.leaderPid,
        // Only the child's own detached group (pgid === its pid) is provable.
        processGroupId: input.processGroupId === input.leaderPid ? input.processGroupId : null,
        leaderStartedAt: null,
        leaderCommand: null,
        argv: input.argv,
        startedAt: new Date().toISOString(),
        hostPid: process.pid,
        hostGeneration: hostGeneration(),
      }
      // The durable record lands BEFORE the identity probe: a wedged `ps`
      // can neither keep the leader unrecorded nor pin close() on it, and a
      // crash inside the probe still leaves a fail-closed record behind.
      mkdirSync(storeDir, { recursive: true })
      writeFileSync(recordPath(input.leaderPid), JSON.stringify(record))
      const identity = await probeIdentity(input.leaderPid)
      if (identity === undefined) return record
      const identified: OwnedProcessRecord = {
        ...record,
        leaderStartedAt: identity.startedAt,
        leaderCommand: identity.command,
      }
      // A vanished store entry is external cleanup — never resurrect it.
      if (existsSync(recordPath(input.leaderPid))) writeFileSync(recordPath(input.leaderPid), JSON.stringify(identified))
      return identified
    },
    reapOwnedProcess,
    reconcileOwnedProcesses,
  }
}

let shared: ProcessOwnership | undefined
// The plugin-wide instance — every spawn/close path shares one run id and
// one store, so a reconcile never races its own run's records.
export const sharedProcessOwnership = (): ProcessOwnership => (shared ??= createProcessOwnership())
