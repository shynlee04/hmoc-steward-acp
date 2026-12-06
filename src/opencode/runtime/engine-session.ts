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
import { clearSessionCatalogs } from "./catalog-state"
import { isPinnedEngineMismatch, noOtherExecuting, sameArtifactIdentity, TrajectoryAdmissionRefusal } from "./engine-policy"
import type { RetryInvocation } from "./engine-retry"
import { journal } from "./journal"
import { interruptible } from "./language-stream"
import { closeAllMcpBridges } from "./mcp-bridge-session"
import type { ProviderRuntime, RuntimeSessionBridge } from "./state"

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

const buildRuntimeSessionBridge = (runtime: ProviderRuntime, session: CanonicalHarnessSession): RuntimeSessionBridge =>
  createSessionBridge({
    client: session.client,
    authorize: async (input) => {
      if (runtime.closeStarted && input.operation !== "cancel") return { kind: "refused", reason: "native delegation owner is closing" }
      if (input.operation !== "new" && input.foreignSessionId !== undefined) {
        const owner = runtime.foreignToChild.get(input.foreignSessionId)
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
const isCrossAccountLoadFailure = (error: unknown): error is AcpError =>
  error instanceof AcpError &&
  error.operation === "load" &&
  classifySessionLoadError(error).isCrossAccountOrStoreError

// A foreign error is terminal when the boundary says so — a recognized
// dialect failure class, permanent code evidence, or a cross-account/GEMINI_HOME
// session/load store mismatch (MH-19). Vendor kind strings never reach this module (REQ-HARN-02).
export const terminalForeignFailure = (error: unknown): error is AcpError =>
  error instanceof AcpError && (error.terminal || isCrossAccountLoadFailure(error))

interface StartingSessionMeta {
  readonly accountId: string | undefined
  readonly launchIdentity: ArtifactIdentity | undefined
}

const sessionStartingMeta = new WeakMap<Promise<CanonicalHarnessSession>, StartingSessionMeta>()

const startingMatchesRequest = (
  meta: StartingSessionMeta | undefined,
  requestedAccountId: string | undefined,
  launch: NativeCreationLaunch | undefined,
): boolean => {
  if (meta === undefined) return true
  if ((requestedAccountId ?? undefined) !== (meta.accountId ?? undefined)) return false
  if (launch?.identity !== undefined) return sameArtifactIdentity(meta.launchIdentity, launch.identity)
  return meta.launchIdentity === undefined
}

export const ensureSession = async (
  runtime: ProviderRuntime,
  retry?: RetryInvocation,
  launch?: NativeCreationLaunch,
  prepared?: PreparedEngineLaunch,
  requestedAccountId?: string,
): Promise<CanonicalHarnessSession> => {
  let pendingPreparedLaunch = prepared
  const waitForMismatchedStart = async (inFlight: Promise<CanonicalHarnessSession>): Promise<void> => {
    const settled = inFlight.then(() => undefined, () => undefined)
    if (retry !== undefined) await interruptible(settled, retry.signal)
    else await settled
  }
  const prepareForSpawn = async (): Promise<CanonicalHarnessSession | undefined> => {
    for (;;) {
      const inFlightStart = runtime.sessionStarting
      if (inFlightStart !== undefined) {
        if (startingMatchesRequest(sessionStartingMeta.get(inFlightStart), requestedAccountId, launch)) {
          return retry === undefined ? inFlightStart : undefined
        }
        await waitForMismatchedStart(inFlightStart)
        continue
      }
      const canRecycle = noOtherExecuting(runtime)
      const pinnedArtifactMismatch = isPinnedEngineMismatch(runtime, launch)
      const accountMismatch =
        runtime.session !== undefined &&
        (requestedAccountId ?? undefined) !== (runtime.boundAccountId ?? undefined)
      if (
        runtime.session !== undefined &&
        runtime.session.alive &&
        (pinnedArtifactMismatch || accountMismatch) &&
        !canRecycle
      ) {
        journal(runtime, {
          event: "refused",
          reason: accountMismatch ? "busy-account-engine" : "busy-pinned-engine",
        })
        throw new TrajectoryAdmissionRefusal(
          accountMismatch
            ? `native delegation: ${runtime.options.profile.id} engine is busy serving account ${runtime.boundAccountId ?? "default"} and cannot satisfy account ${requestedAccountId ?? "default"} while another turn is active`
            : `native delegation: ${runtime.options.profile.id} engine is busy serving a pinned artifact and cannot satisfy a mismatched request while another turn is active`,
          accountMismatch ? "busy-account-engine" : "busy-pinned-engine",
        )
      }
      if (
        runtime.session !== undefined &&
        (runtime.pendingAuthRecycle || runtime.boundAuthEpoch < runtime.knownAuthEpoch || pinnedArtifactMismatch || accountMismatch) &&
        canRecycle
      ) {
        if (accountMismatch) pendingPreparedLaunch = undefined
        runtime.pendingAuthRecycle = false
        const stale = runtime.session
        runtime.session = undefined
        runtime.sessionStarting = undefined
        runtime.sessionBridge = undefined
        runtime.sessionPinnedArtifact = undefined
        runtime.boundAccountId = undefined
        runtime.attached = new Set()
        runtime.toolBridges.clear()
        await closeAllMcpBridges(runtime)
        clearSessionCatalogs(runtime)
        runtime.boundAuthEpoch = runtime.knownAuthEpoch
        await stale.close().catch((cause: unknown) => {
          journal(runtime, { event: "close-error", detail: cause instanceof Error ? cause.message : String(cause) })
        })
      }
      if (runtime.session?.alive) return runtime.session
      return undefined
    }
  }
  const initial = await prepareForSpawn()
  if (initial !== undefined) return initial
  const spawn = async (): Promise<CanonicalHarnessSession> => {
    const ready = await prepareForSpawn()
    if (ready !== undefined) return ready
    if (runtime.sessionStarting !== undefined) {
      if (startingMatchesRequest(sessionStartingMeta.get(runtime.sessionStarting), requestedAccountId, launch)) {
        return runtime.sessionStarting
      }
      await waitForMismatchedStart(runtime.sessionStarting)
      return spawn()
    }
    const starting = (async () => {
      const spawnEpoch = runtime.knownAuthEpoch
      const usePrepared = pendingPreparedLaunch
      pendingPreparedLaunch = undefined
      const launchInput = {
        cwd: runtime.options.cwd,
        events: runtime.events,
        clientCapabilities: { plan: true, subagents: true },
        ...(requestedAccountId === undefined ? {} : { accountId: requestedAccountId }),
        ...(launch === undefined ? {} : { launch }),
        hostPermissionAssertAvailable: runtime.fsCapable,
        ...(runtime.options.fsTakeoverEvidence === undefined ? {} : { fsTakeoverEvidence: runtime.options.fsTakeoverEvidence }),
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
                      events: runtime.events,
                      clientCapabilities: { plan: true, subagents: true },
                      ...(launch === undefined ? {} : { launch }),
                    }),
              runtime.options.profile.dialect.sessionSystemPromptMeta,
            )
      runtime.session = spawned
      runtime.sessionBridge = buildRuntimeSessionBridge(runtime, spawned)
      runtime.sessionPinnedArtifact = launch?.identity
      runtime.boundAccountId = requestedAccountId
      runtime.boundAuthEpoch = spawnEpoch
      runtime.pendingAuthRecycle = runtime.knownAuthEpoch > spawnEpoch
      runtime.attached = new Set()
      runtime.toolBridges.clear()
      await closeAllMcpBridges(runtime)
      clearSessionCatalogs(runtime)
      return spawned
    })()
    sessionStartingMeta.set(starting, { accountId: requestedAccountId, launchIdentity: launch?.identity })
    runtime.sessionStarting = starting
    try { return await starting }
    finally { if (runtime.sessionStarting === starting) runtime.sessionStarting = undefined }
  }
  // Coalesce only physical initialization for a matching account/artifact, never a child's retry wait.
  return retry === undefined ? spawn() : retry.operation("connect", spawn, undefined, () => {
    if (runtime.session?.alive) {
      if (!isPinnedEngineMismatch(runtime, launch) && (requestedAccountId ?? undefined) === (runtime.boundAccountId ?? undefined)) {
        return { value: runtime.session }
      }
      return undefined
    }
    if (
      runtime.sessionStarting !== undefined &&
      startingMatchesRequest(sessionStartingMeta.get(runtime.sessionStarting), requestedAccountId, launch)
    ) {
      return { value: runtime.sessionStarting }
    }
    return undefined
  })
}
