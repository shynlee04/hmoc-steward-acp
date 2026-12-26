import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { AcpError, type LoadSessionResult, type McpServerEntry, type SessionUpdate } from "../../acp"
import { advertisesLoadSession, classifySessionLoadError } from "../../acp-session-core"
import { frozenCreationSettings, type ContinuationDriftVerdict } from "../../continuation-provenance"
import type { ConfigWriteContext } from "../../core/harness-session"
import { currentSettingsView } from "../../core/native-binding"
import type { LiveSessionCatalogSnapshot, TrajectorySwitchCause } from "../../core/trajectory-transition-planner"
import { advertisesResumeSession, systemPromptModeFor, type V1SessionInput } from "../../harnesses/v1-session"
import type { CanonicalSetConfigOptionRequest, CanonicalSystemPrompt } from "../../protocol/canonical"
import { decideContinuationReconciliation, evaluateResumeVerdict } from "../../resume-policy"
import type { CanonicalHarnessSession, OwnedTrajectoryBinding } from "../provider-types"
import { buildLiveCatalogSnapshot } from "../native-switch"
import { recordCatalogObservation } from "./catalog-evidence"
import { dropSessionCatalog, journalDriftVerdict, learnSession } from "./catalog-state"
import { initConfigWrite } from "./creation-settings"
import { markAccountAuthVerified, notifyAuthEpochAdvance, rejectSessionAuth } from "./engine-auth"
import { unwrapBridge, type RuntimeServingSession } from "./engine-session"
import { journal } from "./journal"
import {
  closeSessionMcpBridge,
  finalizeSessionParkedHostToolsPreview,
  openRuntimeSessionMcpBridge,
  refreshSessionMcpBridgeExposure,
  resolveSessionParkedHostToolsPreview,
} from "./mcp-bridge-session"
import { accountKeyOf } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

export interface AttachForeignSessionInput {
  readonly runtime: ProviderRuntime
  readonly binding: OwnedTrajectoryBinding
  readonly sessionID: string
  readonly mcpServers?: readonly McpServerEntry[]
  readonly systemPrompt?: CanonicalSystemPrompt
  readonly session?: Pick<CanonicalHarnessSession, "provenance" | "capabilities"> & {
    readonly resumeSession?: RuntimeServingSession["resumeSession"]
  }
  readonly hostSessionId?: string
  readonly call?: LanguageModelV3CallOptions
  readonly callTools?: LanguageModelV3CallOptions["tools"]
  readonly allowNeverPromptedFallback?: boolean
  readonly forceLoadForReplay?: boolean
  readonly probeOnly?: boolean
  readonly driftJournalTag?: "load" | "reconcile"
  readonly onReplayUpdate?: (update: SessionUpdate) => void
  readonly verifyReplayed?: () => { readonly ok: true } | { readonly ok: false; readonly reason: string }
}

export type AttachForeignSessionResult =
  | {
      readonly kind: "attached"
      readonly settings: { readonly model?: string; readonly thinking?: string }
      readonly catalog?: LiveSessionCatalogSnapshot
      readonly loaded: LoadSessionResult
      readonly observedAt: string
      readonly verdict?: ContinuationDriftVerdict
      readonly mcpActive: boolean
      readonly alreadyAttached: boolean
    }
  | { readonly kind: "replay-rejected"; readonly reason: string }
  | { readonly kind: "rotate-fresh"; readonly cause: TrajectorySwitchCause; readonly reason: string }
  | { readonly kind: "error"; readonly error: unknown }

const liveCatalogSnapshotOf = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  binding?: Pick<OwnedTrajectoryBinding, "supportsCompact" | "baselineModeId" | "accountId">,
): LiveSessionCatalogSnapshot | undefined =>
  buildLiveCatalogSnapshot({
    profile: runtime.options.profile,
    observed: runtime.sessionCatalogs.getFor(binding?.accountId, foreignSessionID),
    ...(binding?.baselineModeId === undefined ? {} : { baselineModeId: binding.baselineModeId }),
    ...(binding?.supportsCompact === undefined ? {} : { supportsCompact: binding.supportsCompact }),
  })

const resolveAccountSlot = (
  runtime: ProviderRuntime,
  accountId: string | undefined,
  session?: object,
) => {
  const bySession = runtime.enginePool.slotForSession(session)
  if (bySession !== undefined) return bySession
  const byAccount = runtime.enginePool.peekSlot(accountId)
  if (byAccount !== undefined) return byAccount
  const current = runtime.enginePool.currentSlot()
  return current?.accountId === accountId ? current : undefined
}

export async function attachForeignSession(
  input: AttachForeignSessionInput,
): Promise<AttachForeignSessionResult> {
  const { runtime, binding, sessionID } = input
  const foreignSessionID = binding.foreignSessionID
  const hostSessionId = input.hostSessionId ?? sessionID

  if (runtime.isForeignAttached(binding.accountId, foreignSessionID, true)) {
    const owner = runtime.foreignToChild.getFor(binding.accountId, foreignSessionID)
    if (owner !== sessionID) {
      return {
        kind: "error",
        error: new Error(
          `native delegation: foreign session ${foreignSessionID} is attached under child ${owner} — ${sessionID} cannot claim another child's attachment`,
        ),
      }
    }
    const existing = runtime.sessionCatalogs.getFor(binding.accountId, foreignSessionID)
    const snapshot = liveCatalogSnapshotOf(runtime, foreignSessionID, binding)
    const existingBridge = runtime.mcpBridges.get(hostSessionId) ?? runtime.mcpBridges.get(sessionID)
    if (existingBridge !== undefined) {
      if (input.call !== undefined || input.callTools !== undefined || runtime.options.parkedHostTools !== undefined) {
        const preview = await resolveSessionParkedHostToolsPreview(runtime, {
          childSessionID: sessionID,
          ...(input.call === undefined ? {} : { call: input.call }),
          ...(input.callTools === undefined ? {} : { tools: input.callTools }),
        })
        existingBridge.setParkedTools?.(finalizeSessionParkedHostToolsPreview(runtime, preview))
      }
      await refreshSessionMcpBridgeExposure(runtime, existingBridge, sessionID)
    }
    const mcpActive = existingBridge !== undefined
    return {
      kind: "attached",
      settings: {
        ...(existing?.model?.currentValue === undefined ? {} : { model: existing.model.currentValue }),
        ...(existing?.thinking?.currentValue === undefined ? {} : { thinking: existing.thinking.currentValue }),
      },
      ...(snapshot === undefined ? {} : { catalog: snapshot }),
      loaded: {},
      observedAt: new Date().toISOString(),
      mcpActive,
      alreadyAttached: true,
    }
  }

  const claimOwner = runtime.foreignToChild.getFor(binding.accountId, foreignSessionID)
  if (claimOwner !== undefined && claimOwner !== sessionID) {
    return {
      kind: "error",
      error: new Error(
        `native delegation: foreign session ${foreignSessionID} is claimed by child ${claimOwner} on this engine — ${sessionID} cannot load another child's session`,
      ),
    }
  }
  if (claimOwner === undefined) {
    runtime.foreignToChild.setFor(binding.accountId, foreignSessionID, sessionID)
    runtime.childAccountIds.set(sessionID, binding.accountId)
  }

  const owningSlot = resolveAccountSlot(runtime, binding.accountId, input.session)
  const session = input.session ?? owningSlot?.session
  if (session === undefined) {
    return {
      kind: "error",
      error: new Error(`native delegation: no serving session available to attach foreign session ${foreignSessionID}`),
    }
  }

  const supportsLoad = advertisesLoadSession(session.capabilities.initialized)
  const supportsResume = advertisesResumeSession(session.capabilities.initialized)
  const requireLoadReplay = input.forceLoadForReplay === true
  if (
    session.capabilities.initialized !== undefined &&
    (requireLoadReplay ? !supportsLoad : !supportsLoad && !supportsResume)
  ) {
    return {
      kind: "error",
      error: new Error(
        `native delegation: ${runtime.options.profile.id} did not advertise the ACP loadSession capability — bound foreign session ${foreignSessionID} cannot be re-attached; start a new delegated session instead`,
      ),
    }
  }

  dropSessionCatalog(runtime, foreignSessionID, binding.accountId, true)
  const mcp = await openRuntimeSessionMcpBridge(runtime, session, {
    bridgeKey: hostSessionId,
    parentSessionID: sessionID,
    foreignSessionID,
    ...(binding.accountId === undefined ? {} : { accountId: binding.accountId }),
    ...(input.call === undefined ? {} : { call: input.call }),
    ...(input.callTools === undefined ? {} : { callTools: input.callTools }),
  })
  const effectiveMcpServers = input.mcpServers ?? mcp.mcpServers
  const effectiveSystemPrompt = input.systemPrompt ?? [binding.roleSystemText, binding.operator?.text].filter(Boolean).join("\n\n")
  const promptMode =
    runtime.options.profile.dialect.sessionSystemPromptMeta === undefined
      ? systemPromptModeFor(session.capabilities.initialized)
      : undefined
  const promptForSession =
    effectiveSystemPrompt.length > 0 &&
    (runtime.options.profile.dialect.sessionSystemPromptMeta !== undefined || promptMode !== undefined)
      ? effectiveSystemPrompt
      : undefined
  const useResume = supportsResume && !requireLoadReplay
  const attachInput: V1SessionInput | undefined =
    useResume || effectiveMcpServers !== undefined || promptForSession !== undefined
      ? {
          ...(useResume ? { preferResume: true } : {}),
          ...(effectiveMcpServers === undefined ? {} : { mcpServers: effectiveMcpServers }),
          ...(promptForSession === undefined ? {} : { systemPrompt: promptForSession }),
          ...(promptForSession === undefined || promptMode === undefined ? {} : { systemPromptMode: promptMode }),
        }
      : undefined
  const closeOpenedMcp = async (): Promise<void> => {
    if (mcp.bridge === undefined) return
    if (runtime.mcpBridges.get(hostSessionId) === mcp.bridge) {
      await closeSessionMcpBridge(runtime, hostSessionId)
    } else {
      await mcp.bridge.close().catch(() => {})
    }
  }

  const sink = input.onReplayUpdate
  if (sink !== undefined) runtime.sinks.setFor(binding.accountId, foreignSessionID, sink)
  let loaded: LoadSessionResult
  try {
    let resumed: { readonly observation?: LoadSessionResult }
    if ("resumeSession" in session && typeof session.resumeSession === "function") {
      resumed = await session.resumeSession(hostSessionId, foreignSessionID, runtime.options.cwd, attachInput)
    } else {
      const resumeBridge = owningSlot?.sessionBridge
      if (resumeBridge === undefined) {
        throw new Error(`native delegation: no serving session bridge available to attach foreign session ${foreignSessionID}`)
      }
      resumed = unwrapBridge(
        await resumeBridge.resumeSession({
          hostSessionId,
          cwd: runtime.options.cwd,
          request: {
            sessionId: foreignSessionID,
            cwd: runtime.options.cwd,
            ...(effectiveMcpServers === undefined ? {} : { mcpServers: effectiveMcpServers }),
            ...(promptForSession === undefined ? {} : { systemPrompt: promptForSession }),
          },
          ...(attachInput === undefined ? {} : { input: attachInput }),
        }),
      )
    }
    loaded = resumed.observation ?? {}
  } catch (error) {
    await closeOpenedMcp()
    if (
      runtime.options.profile.dialect.neverPromptedLoad32602Fallback === true &&
      error instanceof AcpError &&
      error.code === -32602 &&
      binding.turn === 0 &&
      input.allowNeverPromptedFallback === true
    ) {
      journal(runtime, {
        event: "reconcile",
        outcome: "fresh-fallback",
        reason: "never-prompted-load-32602",
        childSession: sessionID,
        foreignSession: foreignSessionID,
        turn: binding.turn,
      })
      return { kind: "rotate-fresh", cause: "fallback", reason: "never-prompted-load-32602" }
    }
    if (
      error instanceof AcpError &&
      error.operation === "load" &&
      classifySessionLoadError(error, runtime.options.profile.crossAccountLoadPatterns).isCrossAccountOrStoreError
    ) {
      const storeLabel = runtime.options.profile.accountIsolation?.storeLabel ?? "current account store"
      return {
        kind: "error",
        error: new Error(
          `native delegation: foreign session ${foreignSessionID} could not be loaded via session/load in the ${storeLabel} (${error.wireMessage}) — cross-account resume is refused; re-authenticate via ${runtime.options.profile.copy.signIn} or start a new delegated child session`,
          { cause: error },
        ),
      }
    }
    return { kind: "error", error }
  } finally {
    if (sink !== undefined && runtime.sinks.getFor(binding.accountId, foreignSessionID) === sink) {
      runtime.sinks.deleteFor(binding.accountId, foreignSessionID)
    }
  }

  const observedAt = new Date().toISOString()
  recordCatalogObservation(runtime, "session/load", session, foreignSessionID, sessionID, loaded, observedAt, binding.accountId, true)
  if (loaded.latestAuthStatus?.state === "unauthenticated") {
    runtime.enginePool.unbindHost(hostSessionId, foreignSessionID, owningSlot?.accountKey)
    await closeOpenedMcp()
    return { kind: "error", error: await rejectSessionAuth(runtime, binding.accountId) }
  }
  learnSession(runtime, foreignSessionID, loaded, "session/load", binding.accountId, true)
  if (input.verifyReplayed !== undefined) {
    const replayCheck = input.verifyReplayed()
    if (!replayCheck.ok) {
      await closeOpenedMcp()
      return { kind: "replay-rejected", reason: replayCheck.reason }
    }
  }
  if (input.probeOnly === true) {
    // ADR-008 recovery probe: read-only replay verification — zero settings
    // mutations, zero retained attachment, and zero leaked MCP bridge.
    await closeOpenedMcp()
    const frozen = frozenCreationSettings(currentSettingsView(binding))
    const catalog = runtime.sessionCatalogs.getFor(binding.accountId, foreignSessionID)
    const verdict = evaluateResumeVerdict(frozen, catalog)
    if (verdict.kind === "refused") runtime.refusedForeign.setFor(binding.accountId, foreignSessionID, verdict)
    journalDriftVerdict(runtime, input.driftJournalTag ?? "reconcile", foreignSessionID, sessionID, verdict, binding.turn)
    const snapshot = liveCatalogSnapshotOf(runtime, foreignSessionID, binding)
    return {
      kind: "attached",
      settings: {
        ...(catalog?.model?.currentValue === undefined ? {} : { model: catalog.model.currentValue }),
        ...(catalog?.thinking?.currentValue === undefined ? {} : { thinking: catalog.thinking.currentValue }),
      },
      ...(snapshot === undefined ? {} : { catalog: snapshot }),
      loaded,
      observedAt,
      verdict,
      mcpActive: false,
      alreadyAttached: false,
    }
  }
  const activeSlot = resolveAccountSlot(runtime, binding.accountId, input.session)
  if (activeSlot !== undefined) runtime.enginePool.attachForeign(activeSlot, foreignSessionID)
  else runtime.attached.add(foreignSessionID)
  const verifiedEpoch = await markAccountAuthVerified(runtime, binding.accountId)
  if (verifiedEpoch !== undefined) await notifyAuthEpochAdvance(runtime, verifiedEpoch)

  const frozen = frozenCreationSettings(currentSettingsView(binding))
  let verdict: ContinuationDriftVerdict | undefined
  try {
    const bridge = activeSlot?.sessionBridge
    const serving = activeSlot?.session
    const writeSession = {
      provenance: session.provenance,
      setConfigOption: (targetHost: string, request: CanonicalSetConfigOptionRequest, context?: ConfigWriteContext) =>
        bridge!.setConfigOption({ hostSessionId: targetHost, cwd: runtime.options.cwd, request, context }).then(unwrapBridge),
    }
    const written = new Set<string>()
    for (;;) {
      const catalog = runtime.sessionCatalogs.getFor(binding.accountId, foreignSessionID)
      const decision = decideContinuationReconciliation(frozen, catalog)
      if (decision.kind === "checked") {
        verdict = decision.verdict
        break
      }
      const { facet, target } = decision
      const live = catalog?.[facet]
      if (live === undefined || written.has(facet) || bridge === undefined || serving?.alive !== true || activeSlot?.session !== serving) {
        verdict = evaluateResumeVerdict(frozen, catalog)
        break
      }
      written.add(facet)
      let confirmed: string | undefined
      try {
        confirmed = await initConfigWrite(runtime, writeSession, hostSessionId, foreignSessionID, live.optionId, target, binding.accountId, true)
      } catch {
        journal(runtime, { event: "continuation-reassert", session: sessionID, foreignSession: foreignSessionID, facet, outcome: "rejected" })
      }
      if (confirmed !== target) {
        const evaluated = evaluateResumeVerdict(frozen, runtime.sessionCatalogs.getFor(binding.accountId, foreignSessionID))
        verdict =
          evaluated.kind === "clean"
            ? { kind: "unconfirmed", drifts: [{ facet, frozen: target, reported: confirmed ?? "<unconfirmed>" }], unverified: [facet] }
            : evaluated
        journal(runtime, { event: "continuation-reassert", session: sessionID, foreignSession: foreignSessionID, facet, outcome: "unconfirmed" })
        break
      }
      journal(runtime, { event: "continuation-reassert", session: sessionID, foreignSession: foreignSessionID, facet, outcome: "confirmed" })
    }
    if (verdict.kind === "refused") runtime.refusedForeign.setFor(binding.accountId, foreignSessionID, verdict)
    else if (verdict.kind === "unconfirmed") runtime.unconfirmedForeign.setFor(binding.accountId, foreignSessionID, verdict)
    journalDriftVerdict(runtime, input.driftJournalTag ?? "load", foreignSessionID, sessionID, verdict, binding.turn)
  } catch (error) {
    runtime.enginePool.detachForeign(foreignSessionID, accountKeyOf(binding.accountId))
    await closeOpenedMcp()
    return { kind: "error", error }
  }

  const finalCatalog = runtime.sessionCatalogs.getFor(binding.accountId, foreignSessionID)
  const snapshot = liveCatalogSnapshotOf(runtime, foreignSessionID, binding)
  return {
    kind: "attached",
    settings: {
      ...(finalCatalog?.model?.currentValue === undefined ? {} : { model: finalCatalog.model.currentValue }),
      ...(finalCatalog?.thinking?.currentValue === undefined ? {} : { thinking: finalCatalog.thinking.currentValue }),
    },
    ...(snapshot === undefined ? {} : { catalog: snapshot }),
    loaded,
    observedAt,
    ...(verdict === undefined ? {} : { verdict }),
    mcpActive: mcp.bridge !== undefined || effectiveMcpServers !== undefined,
    alreadyAttached: false,
  }
}
