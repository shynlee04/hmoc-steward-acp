import { Model, Plugin, Provider } from "@opencode/plugin"
import { isUnsupportedOptionalHookError, redactDiagnosticText } from "../core/conflict-diagnostics.mjs"
import { resolveCrossOsEnv, resolveHome } from "../cross-os-platform"
import { isForkNoticeRow } from "../opencode/native-inputs"
import { asPlainRecord, isPlainRecord } from "../protocol/plain-record"
import { collectDirectChildLineageIndex } from "./child-lineage-index"
import {
  createNativeDelegationDriver,
  isForeignSubagentReplaySeedPrompt,
  isRunningForeignObservedChild,
  markNativeDelegationFork,
  markNativeDelegationKind,
  markNativeDelegationModel,
  normalizeSteerSelection,
  shouldQueueSteer,
} from "../opencode/provider-adapter"
import type { NativeDelegationDriver, NativeDelegationDriverOptions, NativeForeignCoverage, NativePermissionBridge, NativePrepareEngine, NativeSpawnEngine, OpenCodeSubagentPort, OpenHarnessSession, SessionOwnershipRegistry } from "../opencode/provider-adapter"
import { nativeBuiltinSelectionGuard, type SelectionObserver } from "./builtin-subagent-guard"
import { createDispatchCell } from "./dispatch-cell"
import type { DispatchCellDeps, ProviderDispatchCell } from "./dispatch-cell"
import { createCatalogPublisher } from "./catalog-publish"
import type { CatalogPublishDeps, CatalogPublisher } from "./catalog-publish"
import { buildSessionCompactionHook, buildSessionContextHook, safeReadSession } from "./session-hooks"
import { isAbsentSessionRead, makeRoleScopePort } from "./role-scope"
import { isAbsentAgentRead } from "./agent-read"
import { mergeEffectivePermissionRules, narrowChildSessionPermissions, type NativePermissionRule } from "../core/permission-policy"
import { createNativeSelectionObserver } from "../opencode/selection-provenance"
import type { NativeSelectionReceipt } from "../opencode/selection-provenance"
import type { NativeForeignChildrenPort } from "../opencode/native-subagent-children"
import type { DetachedSubagentWatcherFactory } from "../core/detached-subagent-watcher"
import type { EngineFsTakeoverEvidence } from "../engine-launch"
import type { NativeFsAssertInput } from "../opencode/native-fs"
import type { WorkspaceGuard } from "../opencode/workspace-guard"
import type { HostFormBridge } from "../opencode/form-bridge"
import type { GranularDenyStore } from "../opencode/granular-deny-kv"
import { historicalOwnerOf, RUNTIME_PROFILES, type HarnessProfile } from "../harness-profile"
import type { BridgeContinuationIdentity, BridgeContinuationRead } from "../opencode/bridge/request"

export { safeReadSession } from "./session-hooks"

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]
type ProviderEditor = Parameters<Parameters<PluginContext["provider"]["transform"]>[0]>[0]
type AgentEditor = Parameters<Parameters<PluginContext["agent"]["transform"]>[0]>[0]
type ProviderAddInput = Parameters<ProviderEditor["add"]>[0]
type ModelInfo = ProviderAddInput["models"][number]
type ProviderInfo = ProviderAddInput["info"]
type ModelRef = Pick<ModelInfo, "providerID" | "id">

const journalRegistrationDrift = (
  pluginId: string,
  subject: string,
  detail: string,
  record?: (row: RegistrationDrift) => void,
) => {
  record?.({ subject, detail })
  console.error(`[${pluginId}] registration drift: ${subject} ${detail} — existing declaration kept`)
}

const parseContinuationPermissions = (raw: unknown): readonly NativePermissionRule[] | undefined => {
  if (!Array.isArray(raw)) return undefined
  const rules: NativePermissionRule[] = []
  for (const entry of raw) {
    const rec = asPlainRecord(entry)
    if (rec === undefined || typeof rec.action !== "string" || typeof rec.resource !== "string") continue
    if (rec.effect === "allow" || rec.effect === "deny" || rec.effect === "ask") {
      rules.push({ action: rec.action, resource: rec.resource, effect: rec.effect })
    }
  }
  return rules.length > 0 ? rules : undefined
}

/**
 * NBR-11 continuation identity: the one projection from a host session row
 * (`Session.Info`) to the identity a bridge continuation must prove. Only
 * `agent`, `parentID`, the stored `Model.Ref`, and session `permissions` are
 * read; every other row field is irrelevant to the guard. A row that carries
 * none projects an empty identity — the guard refuses it by name rather than
 * treating it as open.
 */
export const bridgeContinuationIdentity = (row: unknown): BridgeContinuationIdentity => {
  const record = asPlainRecord(row)
  const agent = typeof record?.agent === "string" && record.agent !== "" ? record.agent : undefined
  const parentID = typeof record?.parentID === "string" && record.parentID !== "" ? record.parentID : undefined
  const model = asPlainRecord(record?.model)
  const providerID = typeof model?.providerID === "string" && model.providerID !== "" ? model.providerID : undefined
  const id = typeof model?.id === "string" && model.id !== "" ? model.id : undefined
  const permissions = parseContinuationPermissions(record?.permissions)
  return {
    ...(agent === undefined ? {} : { agent }),
    ...(parentID === undefined ? {} : { parentID }),
    ...(providerID === undefined || id === undefined
      ? {}
      : {
          model: {
            providerID,
            id,
            ...(typeof model?.variant === "string" && model.variant !== "" ? { variant: model.variant } : {}),
          },
        }),
    ...(permissions === undefined ? {} : { permissions }),
  }
}

export const nativeProviderPackage = (): string =>
  `aisdk:${new URL("../../native-delegate-provider.mjs", import.meta.url).href}`

export const stewardOwnsProvider = (profile: HarnessProfile, record: { readonly package?: string }): boolean =>
  record.package === nativeProviderPackage()

export class ProviderCollisionError extends Error {
  readonly harness: string
  readonly provider: string
  readonly owner: string

  constructor(pluginId: string, profile: HarnessProfile, owner: string) {
    super(
      `${pluginId} provider-collision: Provider ID "${profile.provider}" (required by Harness "${profile.id}") is already owned by ${owner === "" ? "an external provider with no package" : `an external provider (package ${JSON.stringify(owner)})`} — refusing to replace it or install Steward hooks on it`,
    )
    this.name = "ProviderCollisionError"
    this.harness = profile.id
    this.provider = profile.provider
    this.owner = owner
  }
}

export const providerCollisionError = (pluginId: string, profile: HarnessProfile, owner: string): ProviderCollisionError =>
  new ProviderCollisionError(pluginId, profile, owner)

const harnessRef = (profile: HarnessProfile): Readonly<ModelRef> => ({
  providerID: Provider.ID.make(profile.provider),
  id: Model.ID.make(profile.sentinelModel),
})

const isIntegrationID = (value: string): value is NonNullable<ProviderInfo["integrationID"]> =>
  value.length > 0

// Publish enabled Harnesses with `activation: "enabled"` and disabled Harnesses
// with `activation: "disabled"`, stamping `integrationID` (omitting `sourceConnection`)
// so zero-setup vendor CLI discovery stays active with 0 stored credentials (`REQ-HM-05`)
// while OpenCode `/connect` and AccountMenu manage multi-account credentials (`ADR-15D`).
const registerNativeProvider = (
  profile: HarnessProfile,
  pluginId: string,
  inventory: () => readonly ModelInfo[],
  record: (row: RegistrationDrift) => void,
  isEnabled: () => boolean,
) =>
  (editor: ProviderEditor) => {
    const models = inventory()
    const activation = isEnabled() ? ("enabled" as const) : ("disabled" as const)
    const existing = editor.get(profile.provider)
    if (existing !== undefined) {
      if (!stewardOwnsProvider(profile, existing.provider)) {
        throw providerCollisionError(pluginId, profile, String(existing.provider.package ?? ""))
      }
      if (!existing.models.has(profile.sentinelModel)) {
        journalRegistrationDrift(pluginId, `provider "${profile.provider}"`, `declares no "${profile.sentinelModel}" model`, record)
      }
      if (typeof editor.update === "function") {
        editor.update(profile.provider, (provider) => {
          provider.activation = activation
          if (isIntegrationID(profile.provider)) provider.integrationID = profile.provider
        })
      }
      if (typeof editor.models?.set === "function") editor.models.set(profile.provider, models)
      else {
        journalRegistrationDrift(pluginId, `provider "${profile.provider}"`, "editor exposes no models.set — observed vendor models cannot be published", record)
      }
      return
    }
    const info: ProviderInfo = {
      id: Provider.ID.make(profile.provider),
      activation,
      ...(isIntegrationID(profile.provider) ? { integrationID: profile.provider } : {}),
      name: profile.copy.providerName,
      package: nativeProviderPackage(),
    }
    editor.add({ info, models })
  }

const registerNativeDelegateAgent = (profile: HarnessProfile, pluginId: string, record: (row: RegistrationDrift) => void) =>
  (editor: AgentEditor) => {
    const existing = editor.get(profile.internalAgent)
    if (existing !== undefined) {
      const model = existing.model
      const ref = model === undefined ? undefined : `${String(model.providerID)}/${String(model.id)}`
      const sameProvider = model !== undefined && String(model.providerID) === profile.provider && typeof model.id === "string" && model.id.length > 0
      if (!sameProvider) {
        journalRegistrationDrift(pluginId, `agent "${profile.internalAgent}"`, `model is ${ref ?? "unset"}, not ${profile.provider}/${profile.sentinelModel}`, record)
      }
      if (existing.mode === "primary") {
        journalRegistrationDrift(pluginId, `agent "${profile.internalAgent}"`, "mode is primary, not subagent", record)
      }
      return
    }
    editor.update(profile.internalAgent, (agent) => {
      agent.model = { ...harnessRef(profile) }
      agent.mode = "subagent"
      agent.description = profile.copy.agentDescription
      ;(agent.permissions ??= []).push({ action: "question", resource: "*", effect: "ask" })
    })
  }

/**
 * CS-SEAM-04: one typed registration-drift observation. The collection is the
 * interface — console output is the secondary carrier, never the only one — so
 * a host integration can read why a declaration was kept rather than replaced.
 */
export interface RegistrationDrift {
  readonly subject: string
  readonly detail: string
}

export interface HarnessRegistration {
  readonly harness: string
  readonly provider: string
  readonly driver: NativeDelegationDriver
  readonly language: NativeDelegationDriver
  readonly foreignChildren: NativeForeignChildrenPort
  readonly observeCatalog: CatalogPublisher["observe"]
  readonly invalidateCatalog: CatalogPublisher["invalidate"]
  readonly assertSubagentAllowed?: (event: { readonly tool: string; readonly input: unknown }) => void
  readonly observeSubagentBefore: (event: { readonly tool: string; readonly input: unknown }) => void
  readonly observeSelectionEvent: (event: unknown) => void
  /** Every provider/agent/catalog drift observed by this registration generation. */
  readonly drift: readonly RegistrationDrift[]
  readonly disposables: readonly { dispose(): Promise<void> }[]
}
export interface ChildSteerPromptTarget {
  readonly profile: Pick<HarnessProfile, "provider" | "sentinelModel"> & { readonly id?: string }
  readonly cell: ProviderDispatchCell
  readonly driver: NativeDelegationDriver
}

export interface ChildSteerPromptEvent {
  readonly sessionID: string
  delivery?: string
  readonly messageID?: string
  readonly metadata?: Record<string, unknown>
  readonly prompt?: { readonly text?: unknown }
}

const stripDefaultVariantSuffix = (selection: string): string => {
  const trimmed = selection.trim()
  const hash = trimmed.indexOf("#")
  if (hash !== -1 && trimmed.slice(hash + 1).trim() === "default") return trimmed.slice(0, hash).trim()
  return trimmed
}

const selectionFromSessionOrMeta = (
  event: ChildSteerPromptEvent,
  session: { readonly model?: { readonly providerID?: string; readonly id?: string; readonly variant?: string } } | undefined,
  activeProfile: ChildSteerPromptTarget["profile"] | undefined,
): string | undefined => {
  const metaSelection = typeof event.metadata?.["selection"] === "string"
    ? event.metadata["selection"]
    : typeof event.metadata?.["model"] === "string"
      ? event.metadata["model"]
      : undefined
  if (metaSelection !== undefined) return stripDefaultVariantSuffix(metaSelection)
  const model = session?.model
  if (model?.providerID === undefined || model.id === undefined) return undefined
  const rawVariant = Reflect.get(model, "variant")
  const trimmedVariant = typeof rawVariant === "string" ? rawVariant.trim() : ""
  const variantSuffix = trimmedVariant.length > 0 && trimmedVariant !== "default" ? `#${trimmedVariant}` : ""
  if (activeProfile !== undefined && model.providerID === activeProfile.provider) {
    return `${model.id}${variantSuffix}`
  }
  return `${model.providerID}/${model.id}${variantSuffix}`
}

export const handleChildSteerPrompt = async (
  ctx: Pick<PluginContext, "session">,
  event: ChildSteerPromptEvent,
  targets: readonly ChildSteerPromptTarget[],
  ownershipRegistry?: SessionOwnershipRegistry,
): Promise<void> => {
  if (event.delivery !== "steer") return
  if (isForeignSubagentReplaySeedPrompt({ metadata: event.metadata })) return
  const session = await safeReadSession(ctx.session, event.sessionID)
  const sessionModel = asPlainRecord(session?.["model"])
  const sessionProviderID = typeof sessionModel?.["providerID"] === "string" ? sessionModel["providerID"] : undefined
  const sessionModelID = typeof sessionModel?.["id"] === "string" ? sessionModel["id"] : undefined
  const sessionVariant = typeof sessionModel?.["variant"] === "string" ? sessionModel["variant"] : undefined
  const parsedSessionModel =
    sessionProviderID !== undefined && sessionModelID !== undefined
      ? { providerID: sessionProviderID, id: sessionModelID, ...(sessionVariant === undefined ? {} : { variant: sessionVariant }) }
      : undefined
  const ownership = ownershipRegistry?.activeStateOf(event.sessionID)
  if (ownership !== undefined) {
    const activeTurn = ownership.activeTurn
    const activeTarget = activeTurn === undefined ? undefined : targets.find((target) => target.profile.id === activeTurn.harness)
    const activeProfile = activeTurn === undefined
      ? undefined
      : activeTarget?.profile ?? RUNTIME_PROFILES.find((profile) => profile.id === activeTurn.harness)
    const activeProviderID = activeProfile?.provider ?? sessionProviderID
    if (activeProfile !== undefined && sessionProviderID !== undefined && sessionProviderID !== activeProfile.provider) {
      event.delivery = "queue"
      return
    }
    const rawSelection = selectionFromSessionOrMeta(
      event,
      parsedSessionModel === undefined ? undefined : { model: parsedSessionModel },
      activeProfile,
    )
    const incomingSelection =
      rawSelection === undefined ? undefined : normalizeSteerSelection(rawSelection, activeProviderID)
    const rawAgent = typeof event.metadata?.["agent"] === "string"
      ? event.metadata["agent"]
      : session !== undefined
        ? Reflect.get(session, "agent")
        : undefined
    const incomingAgent = typeof rawAgent === "string" && rawAgent.length > 0 ? rawAgent : undefined
    if (shouldQueueSteer({
      ownership,
      ...(activeProviderID === undefined ? {} : { activeProviderID }),
      ...(incomingSelection === undefined ? {} : { incomingSelection }),
      ...(incomingAgent === undefined ? {} : { incomingAgent }),
      ...(activeProfile?.sentinelModel === undefined ? {} : { sentinelModel: activeProfile.sentinelModel }),
    })) {
      event.delivery = "queue"
      return
    }
  }
  let matched: { readonly target: ChildSteerPromptTarget; readonly driver: NativeDelegationDriver } | undefined
  for (const target of targets) {
    const candidateDriver = target.cell.driverFor(event.sessionID) ?? target.driver
    if (candidateDriver.ownsChild(event.sessionID)) {
      matched = { target, driver: candidateDriver }
      break
    }
  }
  if (matched === undefined && sessionProviderID !== undefined) {
    for (const target of targets) {
      if (target.profile.provider === sessionProviderID) {
        matched = { target, driver: target.cell.driverFor(event.sessionID) ?? target.driver }
        break
      }
    }
  }
  if (matched !== undefined) {
    if (
      matched.driver.hasActiveForegroundSubagents?.(event.sessionID) === true ||
      (await isRunningForeignObservedChild(matched.driver, event.sessionID))
    ) {
      event.delivery = "queue"
    }
    return
  }
  for (const target of targets) {
    const candidateDriver = target.cell.driverFor(event.sessionID) ?? target.driver
    if (
      candidateDriver.hasActiveForegroundSubagents?.(event.sessionID) === true ||
      (await isRunningForeignObservedChild(candidateDriver, event.sessionID))
    ) {
      event.delivery = "queue"
      return
    }
  }
}

export interface NativeRegistrationDeps {
  readonly ctx: PluginContext
  readonly pluginId: string
  readonly profile: HarnessProfile
  readonly crossOsEnv?: NativeDelegationDriverOptions["crossOsEnv"]
  readonly spawnEngine: NativeSpawnEngine
  readonly prepareEngine?: NativePrepareEngine
  readonly openSession?: OpenHarnessSession
  readonly fsTakeoverEvidence?: EngineFsTakeoverEvidence | (() => EngineFsTakeoverEvidence | undefined)
  readonly assertPermission?: (input: NativeFsAssertInput) => Promise<void>
  readonly workspaceGuard?: WorkspaceGuard
  readonly permissionBridge?: NativePermissionBridge
  readonly granularDenyStore?: GranularDenyStore
  readonly listHostMcpServers?: () => Promise<readonly string[] | undefined>
  readonly formBridge?: HostFormBridge
  readonly bridgeJournal?: (entry: Record<string, unknown>) => void
  readonly selectionJournal?: (entry: Record<string, unknown>) => void
  readonly bridge?: boolean | "same-provider" | "same-provider-auto"
  readonly subagentPort?: OpenCodeSubagentPort
  readonly registerSelectionObserver?: (harness: string, observer: SelectionObserver) => () => void
  readonly registerSubagentHook?: boolean
  readonly ownershipRegistry?: SessionOwnershipRegistry
  readonly resolveBridge?: () => boolean | "same-provider" | "same-provider-auto"
  readonly resolveEnabled?: () => boolean
  readonly bridgeCatalog?: (sessionID: string) => Promise<import("../opencode/bridge/request").BridgeCatalog>
  readonly cell?: ProviderDispatchCell
  readonly cellToken?: object
  readonly cellDeps?: DispatchCellDeps
  readonly authEpochSink?: (harnessId: string, authEpoch: number) => void | Promise<void>
  readonly onAccountAuthStatus?: (
    harnessId: string,
    accountId: string,
    status: { readonly status: "needs_auth"; readonly message: string } | undefined,
  ) => void | Promise<void>
  readonly foreignCoverage?: NativeForeignCoverage
  readonly detachedChildWatcher?: DetachedSubagentWatcherFactory
  readonly catalog?: CatalogPublishDeps["catalog"]
  readonly registerPromptHook?: boolean
  readonly registerForkHook?: boolean
  readonly forkParents?: Map<string, string>
}

type SharedStepHookEntry = {
  refCount: number
  readonly ready: Promise<{ dispose(): Promise<void> } | undefined>
}

const sharedStepHooks = new WeakMap<object, SharedStepHookEntry>()
const unsupportedStepHookSurfaces = new WeakSet<object>()

const isLineageMarkerForBarrier = (row: unknown, barrierID: string): boolean => {
  const rec = asPlainRecord(row)
  if (rec === undefined) return false
  const meta = asPlainRecord(rec["metadata"])
  return (
    meta?.["source"] === "native-delegation" &&
    meta["kind"] === "subagent-lineage-index" &&
    meta["barrierID"] === barrierID
  )
}

const findUnseenLineageBarrier = (
  infos: readonly unknown[],
): { readonly barrierID: string; readonly isForkNotice: boolean } | undefined => {
  let latestIndex = -1
  let latestBarrierID: string | undefined
  let latestIsForkNotice = false
  let latestAlreadyCovered = false
  for (let i = 0; i < infos.length; i += 1) {
    const rec = asPlainRecord(infos[i])
    const id = typeof rec?.["id"] === "string" && rec["id"].length > 0 ? rec["id"] : undefined
    if (rec === undefined || id === undefined) continue
    if (rec["type"] === "compaction" && rec["status"] === "completed") {
      const summary = typeof rec["summary"] === "string" ? rec["summary"] : ""
      const meta = asPlainRecord(rec["metadata"])
      latestIndex = i
      latestBarrierID = id
      latestIsForkNotice = false
      latestAlreadyCovered =
        summary.includes("<subagent-lineage-index>") || meta?.["subagentLineage"] !== undefined
      continue
    }
    if (rec["type"] === "synthetic" && isForkNoticeRow(rec)) {
      latestIndex = i
      latestBarrierID = id
      latestIsForkNotice = true
      latestAlreadyCovered = false
    }
  }
  if (latestIndex === -1 || latestBarrierID === undefined || latestAlreadyCovered) return undefined
  for (let i = latestIndex + 1; i < infos.length; i += 1) {
    const rec = asPlainRecord(infos[i])
    if (rec?.["type"] === "synthetic" && isLineageMarkerForBarrier(rec, latestBarrierID)) {
      return undefined
    }
  }
  return { barrierID: latestBarrierID, isForkNotice: latestIsForkNotice }
}

const buildExperimentalStepLineageHook = (ctx: PluginContext) => async (rawEvent: unknown): Promise<void> => {
  const event = asPlainRecord(rawEvent)
  const sessionID = typeof event?.["sessionID"] === "string" && event["sessionID"].length > 0 ? event["sessionID"] : undefined
  const messages = event?.["messages"]
  if (sessionID === undefined || !Array.isArray(messages)) return
  const lookup = ctx.session.context
  if (typeof lookup !== "function") return
  const infos = await lookup({ sessionID }).catch(() => undefined)
  if (!Array.isArray(infos) || infos.length === 0) return
  const barrier = findUnseenLineageBarrier(infos)
  if (barrier === undefined) return
  if (messages.some((entry) => isLineageMarkerForBarrier(entry, barrier.barrierID))) return
  let lineage = await collectDirectChildLineageIndex(ctx.session, sessionID)
  if (lineage === undefined && barrier.isForkNotice) {
    const sessionRow = await safeReadSession(ctx.session, sessionID)
    const forkRec = asPlainRecord(sessionRow?.["fork"])
    const forkParentID = typeof forkRec?.["sessionID"] === "string" && forkRec["sessionID"].length > 0
      ? forkRec["sessionID"]
      : undefined
    if (forkParentID !== undefined && forkParentID !== sessionID) {
      lineage = await collectDirectChildLineageIndex(ctx.session, forkParentID)
    }
  }
  if (lineage === undefined) return
  messages.push({
    text: lineage.text,
    description: "Subagent lineage index",
    metadata: {
      source: "native-delegation",
      kind: "subagent-lineage-index",
      barrierID: barrier.barrierID,
    },
  })
}

const registerOptionalExperimentalStepHook = async (
  ctx: PluginContext,
  pluginId: string,
  bridgeJournal?: (entry: Record<string, unknown>) => void,
): Promise<{ dispose(): Promise<void> } | undefined> => {
  const sessionSurface: unknown = ctx.session
  if (sessionSurface === null || typeof sessionSurface !== "object") return undefined
  if (unsupportedStepHookSurfaces.has(sessionSurface)) return undefined
  const hookMethod: unknown = Reflect.get(sessionSurface, "hook")
  if (typeof hookMethod !== "function") return undefined

  let entry = sharedStepHooks.get(sessionSurface)
  if (entry === undefined) {
    const callback = buildExperimentalStepLineageHook(ctx)
    const ready = (async (): Promise<{ dispose(): Promise<void> } | undefined> => {
      try {
        const registered: unknown = await Promise.resolve(
          Reflect.apply(hookMethod, sessionSurface, ["experimental.step", callback]),
        )
        const disposeFn = isPlainRecord(registered) ? registered["dispose"] : undefined
        if (typeof disposeFn === "function") {
          return {
            dispose: async () => {
              await Promise.resolve(Reflect.apply(disposeFn, registered, []))
            },
          }
        }
        return { dispose: async () => {} }
      } catch (error) {
        if (!isUnsupportedOptionalHookError(error)) {
          sharedStepHooks.delete(sessionSurface)
          throw error
        }
        unsupportedStepHookSurfaces.add(sessionSurface)
        sharedStepHooks.delete(sessionSurface)
        const osEnv = resolveCrossOsEnv()
        const redactOpts = { homeDir: resolveHome(osEnv), env: osEnv.env, platform: osEnv.platform }
        const message = redactDiagnosticText(
          error instanceof Error ? error.message : String(error),
          redactOpts,
        ).slice(0, 240)
        console.warn(`[${pluginId}] optional session.hook("experimental.step") unavailable — continuing without step lineage injection (${message})`)
        bridgeJournal?.({
          event: "optional-hook-absent",
          hook: "session.experimental.step",
          message,
        })
        return undefined
      }
    })()
    entry = { refCount: 0, ready }
    sharedStepHooks.set(sessionSurface, entry)
  }

  entry.refCount += 1
  const currentEntry = entry
  let underlying: { dispose(): Promise<void> } | undefined
  try {
    underlying = await currentEntry.ready
  } catch (error) {
    currentEntry.refCount = Math.max(0, currentEntry.refCount - 1)
    if (currentEntry.refCount === 0 && sharedStepHooks.get(sessionSurface) === currentEntry) {
      sharedStepHooks.delete(sessionSurface)
    }
    throw error
  }
  if (underlying === undefined) {
    currentEntry.refCount = Math.max(0, currentEntry.refCount - 1)
    if (currentEntry.refCount === 0 && sharedStepHooks.get(sessionSurface) === currentEntry) {
      sharedStepHooks.delete(sessionSurface)
    }
    return undefined
  }
  let disposed = false
  return {
    dispose: async () => {
      if (disposed) return
      disposed = true
      currentEntry.refCount = Math.max(0, currentEntry.refCount - 1)
      if (currentEntry.refCount === 0 && sharedStepHooks.get(sessionSurface) === currentEntry) {
        sharedStepHooks.delete(sessionSurface)
        await underlying.dispose()
      }
    },
  }
}

export const registerHarnessDelegation = async (deps: NativeRegistrationDeps): Promise<HarnessRegistration> => {
  const { ctx, pluginId, profile } = deps
  // CS-SEAM-04: one typed drift collection per registration generation. Console
  // logging stays the secondary carrier; a host integration reads this row set
  // to learn why an existing declaration was kept rather than replaced.
  const drift: RegistrationDrift[] = []
  const recordDrift = (row: RegistrationDrift): void => {
    if (drift.some((existing) => existing.subject === row.subject && existing.detail === row.detail)) return
    drift.push(row)
  }
  const cell = deps.cell ?? createDispatchCell(profile.provider, profile.sentinelModel)
  const cellToken = deps.cellToken ?? {}
  const cellDeps: DispatchCellDeps = deps.cellDeps ?? {
    resolveEndpoint: async () => undefined,
    ...(deps.bridgeJournal === undefined ? {} : { journal: deps.bridgeJournal }),
  }
  const selectionObserver = createNativeSelectionObserver({
    harness: profile.id,
    provider: profile.provider,
    sessionGet: async (sessionID) => typeof ctx.session.get === "function" ? ctx.session.get({ sessionID }) : undefined,
    agentGet: async (agentID) => typeof ctx.agent.get === "function"
      ? ctx.agent.get({ agentID, location: { directory: ctx.location.directory } })
      : undefined,
  })
  const isEnabled = (): boolean => deps.resolveEnabled?.() ?? true
  const assertSubagentAllowed: NonNullable<HarnessRegistration["assertSubagentAllowed"]> = (event) => {
    if (event.tool !== "subagent" || isEnabled()) return
    const input = asPlainRecord(event.input)
    const model = input?.model
    if (input?.agent === profile.internalAgent || model === profile.provider || (typeof model === "string" && model.startsWith(`${profile.provider}/`))) {
      throw new Error(`subagent: Provider "${profile.provider}" (${profile.id}) is disabled in Hivemind Steward settings.`)
    }
  }
  const observeSubagentBefore: HarnessRegistration["observeSubagentBefore"] = (event) => {
    if (event.tool !== "subagent") return
    assertSubagentAllowed(event)
    selectionObserver.observeSubagentBefore(event)
  }
  const catalogPublisher = createCatalogPublisher({
    profile,
    ...(deps.catalog === undefined ? {} : { catalog: deps.catalog }),
    provider: () => ctx.provider,
    enabled: isEnabled,
    journalDrift: (subject, detail) => journalRegistrationDrift(pluginId, subject, detail, recordDrift),
  })
  const assertPermission = deps.assertPermission ??
    (typeof ctx.permission?.assert === "function" ? (input: NativeFsAssertInput) => ctx.permission.assert(input) : undefined)
  const resolveBridge = deps.resolveBridge ?? (deps.bridge === undefined ? undefined : () => deps.bridge)
  const readAgent = async (agentID: string | undefined) => {
    if (agentID === undefined || typeof ctx.agent.get !== "function") return undefined
    try { return await ctx.agent.get({ agentID, location: { directory: ctx.location.directory } }) }
    catch (error) { if (!isAbsentAgentRead(error, agentID)) throw error; return undefined }
  }
  const foreignChildren: NativeForeignChildrenPort = {
      create: async (input) => {
        let parent: Awaited<ReturnType<PluginContext["session"]["get"]>> | undefined
        if (typeof ctx.session.get === "function") {
          try { parent = await ctx.session.get({ sessionID: input.parentID }) }
          catch (error) { if (!isAbsentSessionRead(error, input.parentID)) throw error }
        }
        const [parentAgent, childAgent] = await Promise.all([readAgent(parent?.agent), readAgent(input.agent)])
        const parentRules = mergeEffectivePermissionRules(parentAgent?.data?.permissions ?? [], parent?.permissions ?? [], { tagTrailingHostBrowserAvailabilityDeny: true })
        const childAgentRules = mergeEffectivePermissionRules(childAgent?.data?.permissions ?? [], [], { tagTrailingHostBrowserAvailabilityDeny: true })
        const permissions = narrowChildSessionPermissions({
          parentHasAgent: parentAgent?.data !== undefined,
          parentRules,
          childHasAgent: childAgent?.data !== undefined,
          childAgentRules,
        })
        const childModel = input.model !== undefined
          ? input.model
          : (() => {
              if (parent === undefined) {
                throw new Error(`native delegation: cannot create child ${input.id} without model — parent session ${input.parentID} unavailable`)
              }
              const raw = parent.model
              if (
                raw === null || typeof raw !== "object" || Array.isArray(raw) ||
                typeof raw.providerID !== "string" || raw.providerID.trim() === "" ||
                typeof raw.id !== "string" || raw.id.trim() === "" ||
                (raw.variant !== undefined && (typeof raw.variant !== "string" || raw.variant.trim() === ""))
              ) {
                throw new Error(`native delegation: cannot create child ${input.id} — parent session ${input.parentID} has absent or malformed model`)
              }
              const historical = historicalOwnerOf(raw.providerID)
              if (historical !== undefined) {
                throw new Error(`native delegation: cannot create child ${input.id} — parent session ${input.parentID} model uses retired historical provider "${raw.providerID}" (canonical "${historical.provider}")`)
              }
              return raw
            })()
        return ctx.session.create({
          id: input.id,
          parentID: input.parentID,
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.agent === undefined ? {} : { agent: input.agent }),
          model: childModel,
          ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
          ...(permissions.length === 0 ? {} : { permissions: [...permissions] }),
        })
      },
      prompt: async (input) => ctx.session.prompt({
        sessionID: input.sessionID,
        ...(input.id === undefined ? {} : { id: input.id }),
        text: input.text,
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
        ...(input.resume === undefined ? {} : { resume: input.resume }),
      }),
    }
  const driverOptions: Parameters<typeof createNativeDelegationDriver>[0] = {
    profile,
    cwd: ctx.location.directory,
    ...(deps.crossOsEnv === undefined ? {} : { crossOsEnv: deps.crossOsEnv }),
    // Host storage is shared across plugins: stamp the driver's auth-state and
    // binding writes with this plugin's lock scope so `recordAuthState` and the
    // composition root serialize on the same scope.
    storage: {
      get: ctx.storage.get.bind(ctx.storage),
      set: ctx.storage.set.bind(ctx.storage),
      remove: ctx.storage.remove.bind(ctx.storage),
      lockScope: pluginId,
    },
    ...(deps.prepareEngine === undefined ? {} : { prepareEngine: deps.prepareEngine }),
    ...(deps.openSession === undefined ? {} : { openSession: deps.openSession }),
    ...(deps.detachedChildWatcher === undefined ? {} : { detachedChildWatcher: deps.detachedChildWatcher }),
    ...(deps.fsTakeoverEvidence === undefined ? {} : { fsTakeoverEvidence: deps.fsTakeoverEvidence }),
    ...(assertPermission === undefined ? {} : { assertPermission }),
    ...(deps.workspaceGuard === undefined ? {} : { workspaceGuard: deps.workspaceGuard }),
    ...(deps.permissionBridge === undefined ? {} : { permissionBridge: deps.permissionBridge }),
    ...(deps.granularDenyStore === undefined ? {} : { granularDenyStore: deps.granularDenyStore }),
    ...(deps.listHostMcpServers === undefined ? {} : { listHostMcpServers: deps.listHostMcpServers }),
    ...(deps.subagentPort === undefined ? {} : { subagentPort: deps.subagentPort }),
    ...(deps.formBridge === undefined ? {} : { formBridge: deps.formBridge }),
    ...(deps.bridgeJournal === undefined ? {} : { bridgeJournal: deps.bridgeJournal }),
    onSelection: (receipt: NativeSelectionReceipt) => {
      const entry = { t: "selection", ...receipt }
      if (deps.selectionJournal !== undefined) deps.selectionJournal(entry)
      else console.error(`[${pluginId}] ${JSON.stringify(entry)}`)
    },
    ...(deps.bridgeCatalog === undefined ? {} : { bridgeCatalog: deps.bridgeCatalog }),
    // ACP-V2-01B: every bridge continuation proves the referenced child's own
    // `agent`/`model` from the host's session row before any emission. A read
    // failure propagates as a rejection — the driver folds it into its
    // `unreadable` refusal, never a permissive pass.
    bridgeContinuation: async (sessionID: string): Promise<BridgeContinuationRead> => ({
      kind: "identified",
      identity: bridgeContinuationIdentity(await ctx.session.get({ sessionID })),
    }),
    roleScope: makeRoleScopePort(ctx),
    sessionParentage: async (sessionID) => {
      const read = await ctx.session.get({ sessionID }).then(
        (row) => ({ kind: "row" as const, row }),
        (error: unknown) => ({ kind: "failed" as const, error }),
      )
      if (read.kind === "failed") {
        return {
          kind: "unknown" as const,
          reason: isAbsentSessionRead(read.error, sessionID)
            ? `no session row for ${sessionID}`
            : `session read failed: ${read.error instanceof Error ? read.error.message : String(read.error)}`,
        }
      }
      const parentID = asPlainRecord(read.row)?.parentID
      return typeof parentID === "string" && parentID.length > 0
        ? { kind: "child" as const, parentID }
        : { kind: "root" as const }
    },
    foreignChildren,
    foreignCoverage: deps.foreignCoverage ?? {
      channels: [],
      notes: [`${profile.id}: no evidenced fs/terminal takeover is wired; residual asks remain host-mediated`],
    },
    spawnEngine: deps.spawnEngine,
    ensureWorkEvents: cell.ensureWorkEvents,
    onQuiescent: cell.noteQuiescence,
    onClosed: () => cell.forget(cellToken),
    onCatalogObservation: catalogPublisher.observe,
    ...(deps.onAccountAuthStatus === undefined ? {} : { onAccountAuthStatus: deps.onAccountAuthStatus }),
  }
  if (resolveBridge !== undefined) {
    Object.defineProperty(driverOptions, "bridge", {
      enumerable: true,
      configurable: true,
      get: resolveBridge,
    })
  }
  const driver = createNativeDelegationDriver(
    driverOptions,
    deps.ownershipRegistry === undefined ? undefined : { ownershipRegistry: deps.ownershipRegistry },
  )
  cell.adopt(
    {
      driver,
      harnessId: profile.id,
      ...(deps.resolveEnabled === undefined ? {} : { resolveEnabled: deps.resolveEnabled }),
      ...(deps.authEpochSink === undefined ? {} : { authEpochSink: deps.authEpochSink }),
    },
    cellToken,
    cellDeps,
  )

  const acquired: { dispose(): Promise<void> }[] = []
  const track = async <D extends { dispose(): Promise<void> }>(pending: Promise<D>): Promise<D> => {
    const disposable = await pending
    acquired.push(disposable)
    return disposable
  }
  const disposeQuietly = async (registration: { dispose(): Promise<void> }): Promise<void> => {
    try { await registration.dispose() } catch {}
  }
  try {
    const disposables = [
      await track(ctx.provider.transform((editor) => {
        catalogPublisher.bindEditor(editor)
        registerNativeProvider(profile, pluginId, catalogPublisher.inventory, recordDrift, isEnabled)(editor)
      })),
      ...(typeof ctx.model?.transform !== "function" ? [] : [await track(ctx.model.transform((editor) => {
        const owner = editor.provider.get(profile.provider)?.provider
        if (owner !== undefined && !stewardOwnsProvider(profile, owner)) {
          throw providerCollisionError(pluginId, profile, String(owner.package ?? ""))
        }
      }))]),
      await track(ctx.agent.transform(registerNativeDelegateAgent(profile, pluginId, recordDrift))),
      await track(ctx.aisdk.hook("language", (event) => {
        // The host caches one language object per provider, so the cell reads
        // enablement from the live generation on every call instead of
        // freezing a Gen-1 verdict here.
        event.language = cell.language
      }, { providerID: profile.provider })),
      await track(ctx.session.hook("model.request", async (event) => {
        markNativeDelegationKind({ kind: event.kind, headers: event.headers })
        markNativeDelegationModel({ model: event.model, headers: event.headers })
        selectionObserver.observeModelRequest(event)
        const sessionID = Reflect.get(event, "sessionID")
        if (typeof sessionID === "string" && sessionID.length > 0) {
          const cachedFork = deps.forkParents?.get(sessionID)
          if (cachedFork !== undefined) {
            markNativeDelegationFork({ forkSessionID: cachedFork, headers: event.headers })
          } else if (typeof ctx.session.get === "function") {
            const row = await ctx.session.get({ sessionID }).catch(() => undefined)
            const rowRec = asPlainRecord(row)
            const forkRec = asPlainRecord(rowRec?.["fork"])
            const forkSessionID = typeof forkRec?.["sessionID"] === "string" && forkRec["sessionID"].length > 0
              ? forkRec["sessionID"]
              : undefined
            if (forkSessionID !== undefined) {
              deps.forkParents?.set(sessionID, forkSessionID)
              markNativeDelegationFork({ forkSessionID, headers: event.headers })
            }
          }
        }
      }, { providerID: profile.provider })),
      await track(ctx.session.hook("retry", (event) => { event.decision = { retry: false } }, { providerID: profile.provider })),
      await track(ctx.session.hook("context", buildSessionContextHook({ ctx, pluginId, profile, cell, driver, selectionObserver }), { providerID: profile.provider })),
      await track(ctx.session.hook("compaction", buildSessionCompactionHook({ ctx, pluginId, profile, cell, driver }), { providerID: profile.provider })),
      ...(await (async () => {
        const stepDisposable = await registerOptionalExperimentalStepHook(ctx, pluginId, deps.bridgeJournal)
        if (stepDisposable === undefined) return []
        acquired.push(stepDisposable)
        return [stepDisposable]
      })()),
      ...(deps.registerPromptHook === false ? [] : [await track(ctx.session.hook("prompt", (event) => handleChildSteerPrompt(ctx, event, [{ profile, cell, driver }], deps.ownershipRegistry)))]),
      ...(deps.registerForkHook === false ? [] : [await track(ctx.session.hook("fork", (event) => { if (typeof event?.sessionID === "string" && event.sessionID.length > 0) deps.forkParents?.delete(event.sessionID) }))]),
      ...(deps.registerSubagentHook === false ? [] : [await track(ctx.tool.hook("execute.before", (event) => {
        nativeBuiltinSelectionGuard()(event)
        observeSubagentBefore(event)
      }))]),
      ...(deps.registerSelectionObserver === undefined ? [] : [(() => {
        const unregister = deps.registerSelectionObserver(profile.id, selectionObserver.observeSubagentBefore)
        const disposable = { dispose: async () => unregister() }
        acquired.push(disposable)
        return disposable
      })()]),
    ]
    return {
      harness: profile.id,
      provider: profile.provider,
      driver,
      language: cell.language,
      foreignChildren,
      observeCatalog: catalogPublisher.observe,
      invalidateCatalog: catalogPublisher.invalidate,
      assertSubagentAllowed,
      observeSubagentBefore,
      observeSelectionEvent: selectionObserver.observeHostEvent,
      drift,
      disposables,
    }
  } catch (error) {
    for (const registration of acquired.reverse()) await disposeQuietly(registration)
    await cell.retire(cellToken).catch(() => {})
    throw error
  }
}
