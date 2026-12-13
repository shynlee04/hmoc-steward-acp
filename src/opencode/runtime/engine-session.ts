import { AcpError, type LoadSessionResult, type PromptOutcome } from "../../acp"
import { classifySessionLoadError } from "../../acp-session-core"
import type { ArtifactIdentity } from "../../cross-os-platform"
import type { ConfigWriteContext } from "../../core/harness-session"
import { createSessionBridge, type SessionBridgeResult } from "../../core/session-bridge"
import type { PreparedEngineLaunch } from "../../engine-launch"
import { wrapV1HarnessEngine, type V1SessionInput } from "../../harnesses/v1-session"
import type {
  CanonicalConfigOption,
  CanonicalContentBlock,
  CanonicalNewSessionResponse,
  CanonicalResumeSessionResponse,
  CanonicalSetConfigOptionRequest,
} from "../../protocol/canonical"
import type { CanonicalHarnessSession, NativeCreationLaunch } from "../provider-types"
import { PENDING_SWITCH_PREFIX } from "./binding-format"
import { clearSessionCatalogs, dropSessionCatalog } from "./catalog-state"
import { buildEngineEvents } from "./engine-events"
import { isPinnedEngineMismatch, isSlotBusy, sameArtifactIdentity, TrajectoryAdmissionRefusal } from "./engine-policy"
import type { EnginePoolSlot } from "./engine-pool"
import type { RetryInvocation } from "./engine-retry"
import { journal } from "./journal"
import { interruptible } from "./language-stream"
import { isDriverIdleForAuthRecycle } from "./lifecycle"
import { closeAllMcpBridges, closeSessionMcpBridge } from "./mcp-bridge-session"
import { resolveFsTakeoverEvidence, type ProviderRuntime, type RuntimeSessionBridge } from "./state"

export interface RuntimeServingSession {
  readonly alive: boolean
  readonly provenance: CanonicalHarnessSession["provenance"]
  readonly capabilities: CanonicalHarnessSession["capabilities"]
  newSession(
    hostSessionId: string,
    cwd: string,
    input?: V1SessionInput,
  ): Promise<CanonicalNewSessionResponse & { readonly observation?: LoadSessionResult }>
  resumeSession(
    hostSessionId: string,
    sessionId: string,
    cwd: string,
    input?: V1SessionInput,
  ): Promise<CanonicalResumeSessionResponse & { readonly observation?: LoadSessionResult }>
  setConfigOption(
    hostSessionId: string,
    request: CanonicalSetConfigOptionRequest,
    context?: ConfigWriteContext,
  ): Promise<readonly CanonicalConfigOption[]>
  prompt(
    hostSessionId: string,
    sessionId: string,
    content: string | readonly CanonicalContentBlock[],
    signal?: AbortSignal,
  ): Promise<PromptOutcome>
  cancelSession(hostSessionId: string, sessionId: string): Promise<void>
  close(): Promise<void>
}

export const unwrapBridge = <T>(result: SessionBridgeResult<T>): T => {
  if (result.kind === "ok") return result.value
  const { failure } = result
  if ("cause" in failure && failure.cause !== undefined) throw failure.cause
  if (failure.kind === "unauthorized") throw new Error(`native delegation: session bridge refused — ${failure.reason}`)
  if (failure.kind === "already-bound") throw new Error(`native delegation: host session is already bound to foreign session ${failure.foreignSessionId}`)
  if (failure.kind === "session-mismatch") throw new Error(`native delegation: session bridge mismatch — expected ${failure.expected}, received ${failure.received}`)
  if (failure.kind === "turn-busy") throw new Error(`native delegation: foreign session ${failure.sessionId} already has an active turn`)
  if (failure.kind === "no-active-turn") throw new Error(`native delegation: foreign session ${failure.sessionId} has no active turn to settle`)
  if (failure.kind === "session-not-found") throw new Error("native delegation: foreign session was not found")
  throw new Error(failure.detail)
}

const buildRuntimeSessionBridge = (
  runtime: ProviderRuntime,
  session: CanonicalHarnessSession,
  slot: EnginePoolSlot,
): RuntimeSessionBridge =>
  createSessionBridge({
    client: session.client,
    authorize: async (input) => {
      if (runtime.closeStarted && input.operation !== "cancel") return { kind: "refused", reason: "native delegation owner is closing" }
      if (input.operation !== "new" && input.foreignSessionId !== undefined) {
        const owner = runtime.foreignToChild.getFor(slot.accountKey, input.foreignSessionId)
        if (owner !== undefined && owner !== input.hostSessionId && input.hostSessionId !== `${PENDING_SWITCH_PREFIX}${owner}`) {
          return {
            kind: "refused",
            reason: `foreign session ${input.foreignSessionId} is owned by child ${owner}`,
          }
        }
      }
      return { kind: "allowed" }
    },
  })

// MH-28: the shared session-load classifier owns the code/pattern table;
// native keeps the operation guard (`session/load` only) and the
// AcpError narrowing callers rely on for `wireMessage` copy.
const isCrossAccountLoadFailure = (
  error: unknown,
  crossAccountLoadPatterns?: readonly RegExp[],
): error is AcpError =>
  error instanceof AcpError &&
  error.operation === "load" &&
  classifySessionLoadError(error, crossAccountLoadPatterns).isCrossAccountOrStoreError

// A foreign error is terminal when the boundary says so — a recognized
// dialect failure class, permanent code evidence, or a cross-account
// session/load store mismatch (MH-19). Vendor kind strings never reach this module (REQ-HARN-02).
export const terminalForeignFailure = (
  error: unknown,
  crossAccountLoadPatterns?: readonly RegExp[],
): error is AcpError =>
  error instanceof AcpError && (error.terminal || isCrossAccountLoadFailure(error, crossAccountLoadPatterns))

export const ensureSession = async (
  runtime: ProviderRuntime,
  retry?: RetryInvocation,
  launch?: NativeCreationLaunch,
  prepared?: PreparedEngineLaunch,
  requestedAccountId?: string,
  childSessionID?: string,
): Promise<CanonicalHarnessSession> => {
  let pendingPreparedLaunch = prepared
  const slot = runtime.enginePool.slotFor(requestedAccountId)
  const waitForMismatchedStart = async (inFlight: Promise<CanonicalHarnessSession>): Promise<void> => {
    const settled = inFlight.then(() => undefined, () => undefined)
    if (retry !== undefined) await interruptible(settled, retry.signal)
    else await settled
  }
  const evictStaleSlot = async (): Promise<void> => {
    await runtime.enginePool.evictSlot(slot, {
      knownAuthEpoch: runtime.knownAuthEpoch,
      environmentEpoch: runtime.environmentEpoch,
      onBeforeClose: async (_evicted, foreignIds, noLiveSlotsRemaining) => {
        for (const fid of foreignIds) {
          runtime.toolBridges.deleteFor(slot.accountKey, fid)
          dropSessionCatalog(runtime, fid, slot.accountKey, true)
          const child = runtime.foreignToChild.getFor(slot.accountKey, fid)
          if (child !== undefined) {
            await closeSessionMcpBridge(runtime, child)
            await closeSessionMcpBridge(runtime, `${PENDING_SWITCH_PREFIX}${child}`)
          }
        }
        if (noLiveSlotsRemaining) {
          runtime.toolBridges.clear()
          clearSessionCatalogs(runtime)
          if (isDriverIdleForAuthRecycle(runtime)) await closeAllMcpBridges(runtime)
        }
      },
      onCloseError: (cause: unknown) => {
        journal(runtime, { event: "close-error", detail: cause instanceof Error ? cause.message : String(cause) })
      },
    })
  }
  const prepareForSpawn = async (): Promise<CanonicalHarnessSession | undefined> => {
    for (;;) {
      const inFlightStart = slot.sessionStarting
      if (inFlightStart !== undefined) {
        if (runtime.enginePool.startingMatches(slot, launch, sameArtifactIdentity)) {
          return retry === undefined ? inFlightStart : undefined
        }
        await waitForMismatchedStart(inFlightStart)
        continue
      }
      const canRecycle = !isSlotBusy(runtime, slot, childSessionID)
      const pinnedArtifactMismatch = isPinnedEngineMismatch(runtime, launch, requestedAccountId)
      if (slot.session !== undefined && slot.session.alive && pinnedArtifactMismatch && !canRecycle) {
        journal(runtime, { event: "refused", reason: "busy-pinned-engine" })
        throw new TrajectoryAdmissionRefusal(
          `native delegation: ${runtime.options.profile.id} engine is busy serving a pinned artifact and cannot satisfy a mismatched request while another turn is active`,
          "busy-pinned-engine",
        )
      }
      if (
        slot.session !== undefined &&
        (slot.pendingAuthRecycle ||
          slot.boundAuthEpoch < runtime.knownAuthEpoch ||
          slot.boundEnvironmentEpoch < runtime.environmentEpoch ||
          pinnedArtifactMismatch) &&
        canRecycle
      ) {
        await evictStaleSlot()
      }
      if (slot.session?.alive) {
        runtime.enginePool.focusSlot(slot)
        return slot.session
      }
      return undefined
    }
  }
  const initial = await prepareForSpawn()
  if (initial !== undefined) return initial
  const spawn = async (): Promise<CanonicalHarnessSession> => {
    const ready = await prepareForSpawn()
    if (ready !== undefined) return ready
    if (slot.sessionStarting !== undefined) {
      if (runtime.enginePool.startingMatches(slot, launch, sameArtifactIdentity)) {
        return slot.sessionStarting
      }
      await waitForMismatchedStart(slot.sessionStarting)
      return spawn()
    }
    const starting = (async () => {
      if (runtime.closeStarted) {
        throw new Error("native delegation owner is closing")
      }
      const spawnEpoch = runtime.knownAuthEpoch
      const spawnEnvEpoch = runtime.environmentEpoch
      const usePrepared = pendingPreparedLaunch
      pendingPreparedLaunch = undefined
      const fsTakeoverEvidence = resolveFsTakeoverEvidence(runtime)
      const slotEvents = buildEngineEvents(runtime, slot.accountId)
      const launchInput = {
        cwd: runtime.options.cwd,
        events: slotEvents,
        clientCapabilities: { plan: true, subagents: true },
        ...(requestedAccountId === undefined ? {} : { accountId: requestedAccountId }),
        ...(launch === undefined ? {} : { launch }),
        hostPermissionAssertAvailable: runtime.fsCapable,
        ...(fsTakeoverEvidence === undefined ? {} : { fsTakeoverEvidence }),
      }
      const spawned: CanonicalHarnessSession =
        runtime.options.openSession !== undefined
          ? await runtime.options.openSession(launchInput, usePrepared)
          : wrapV1HarnessEngine(
              runtime.options.profile.id,
              usePrepared !== undefined
                ? await usePrepared.spawn()
                : runtime.options.prepareEngine !== undefined
                  ? await runtime.options.prepareEngine(launchInput).spawn()
                  : await runtime.options.spawnEngine({
                      cwd: runtime.options.cwd,
                      events: slotEvents,
                      clientCapabilities: { plan: true, subagents: true },
                      ...(requestedAccountId === undefined ? {} : { accountId: requestedAccountId }),
                      ...(launch === undefined ? {} : { launch }),
                    }),
              runtime.options.profile.dialect.sessionSystemPromptMeta,
            )
      if (runtime.closeStarted) {
        await spawned.close().catch(() => {})
        throw new Error("native delegation owner is closing")
      }
      const prevForeignIds = [...slot.attached]
      runtime.enginePool.registerSession({
        slot,
        session: spawned,
        bridge: buildRuntimeSessionBridge(runtime, spawned, slot),
        pinnedArtifact: launch?.identity,
        boundAuthEpoch: spawnEpoch,
        boundEnvironmentEpoch: spawnEnvEpoch,
        pendingAuthRecycle: runtime.knownAuthEpoch > spawnEpoch || runtime.environmentEpoch > spawnEnvEpoch,
      })
      for (const fid of prevForeignIds) {
        runtime.toolBridges.deleteFor(slot.accountKey, fid)
        dropSessionCatalog(runtime, fid, slot.accountKey, true)
      }
      return spawned
    })()
    runtime.enginePool.setStarting(slot, starting, launch)
    try { return await starting }
    finally { if (slot.sessionStarting === starting) runtime.enginePool.setStarting(slot, undefined) }
  }
  // Coalesce only physical initialization for a matching account/artifact slot, never a child's retry wait.
  return retry === undefined ? spawn() : retry.operation("connect", spawn, undefined, () => {
    if (slot.session?.alive) {
      if (!isPinnedEngineMismatch(runtime, launch, requestedAccountId)) {
        runtime.enginePool.focusSlot(slot)
        return { value: slot.session }
      }
      return undefined
    }
    if (slot.sessionStarting !== undefined && runtime.enginePool.startingMatches(slot, launch, sameArtifactIdentity)) {
      return { value: slot.sessionStarting }
    }
    return undefined
  })
}
