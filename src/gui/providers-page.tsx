/** @jsxImportSource solid-js */
import type { Context, ServerRef } from "@opencode/plugin/gui"
import { For, Match, Show, Switch, batch, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import {
  STEWARD_PROVIDER_RPC,
  type ProviderBridgeMode,
  type ProviderEnvScope,
  type ProviderPermissionDenyView,
  type ProviderRuntimeCapabilities,
  type ProviderScope,
  type ProviderSummaryView,
} from "../protocol/provider-rpc"
import { harnessUiDescriptor, supportsFromSourceUi } from "../harness-ui-descriptors"
import {
  authStatusLabel,
  authStatusTone,
  formatRelativeChecked,
  formatRpcErrorText,
  versionBadgeLabel,
} from "../protocol/provider-ui-format"
import { HarnessIcon } from "./harness-icons"
import { ProvidersEnvSection } from "./providers-env"
import { ProvidersRuntimeSection, type RuntimeAuthPending } from "./providers-runtime"

export interface ProvidersSettingsPageProps {
  readonly ctx: Context
  readonly target?: string
}

const GLOBAL_SCOPE_VALUE = "__global__"
const EMPTY_DENIES: readonly ProviderPermissionDenyView[] = []
const DEFAULT_CAPABILITIES: ProviderRuntimeCapabilities = {
  canAddHarness: false,
  canApplyUpdate: false,
  canUpdateFromSource: false,
}

const denyFilterForScope = (
  scope: ProviderScope,
  harnessId?: string,
): { readonly scope: ProviderScope; readonly projectRoot?: string; readonly harnessId?: string } => ({
  scope,
  ...(scope.kind === "project" ? { projectRoot: scope.directory } : {}),
  ...(harnessId === undefined ? {} : { harnessId }),
})

const matchTargetHarness = (
  list: readonly ProviderSummaryView[],
  rawTarget: string | undefined,
): string | undefined => {
  const trimmed = rawTarget?.trim()
  if (trimmed === undefined || trimmed === "") return undefined
  return list.find((p) => p.harnessId === trimmed || p.providerId === trimmed)?.harnessId
}

const scopeKeyFor = (serverId: string | undefined, scope: ProviderScope): string =>
  `${serverId ?? ""}:${scope.kind === "global" ? GLOBAL_SCOPE_VALUE : scope.directory}`

const statusDotColor = (p: ProviderSummaryView): string => {
  const tone = authStatusTone(p)
  return tone === "success" ? "#22c55e" : tone === "error" ? "#ef4444" : "#f59e0b"
}

export function ProvidersSettingsPage(props: ProvidersSettingsPageProps) {
  const { ctx } = props

  const availableServers = createMemo<readonly ServerRef[]>(() =>
    ctx.servers
      .list()
      .map((id) => ctx.servers.get(id))
      .filter((s): s is ServerRef => s !== undefined),
  )

  const [selectedServerId, setSelectedServerId] = createSignal<string | undefined>(undefined)
  const activeServer = createMemo<ServerRef | undefined>(() => {
    const list = availableServers()
    if (list.length === 0) return undefined
    const chosen = selectedServerId()
    return (chosen !== undefined ? list.find((s) => s.id === chosen) : undefined) ?? list.find((s) => s.builtin) ?? list[0]
  })

  const [scopeValue, setScopeValue] = createSignal<string>(GLOBAL_SCOPE_VALUE)
  const [loadedScope, setLoadedScope] = createSignal<ProviderScope>({ kind: "global" })
  const [loadedScopeKey, setLoadedScopeKey] = createSignal<string>("")
  const [hostLabel, setHostLabel] = createSignal<string>("local")
  const [lastCheckedAt, setLastCheckedAt] = createSignal<string | null>(null)
  const [providers, setProviders] = createSignal<readonly ProviderSummaryView[]>([])
  const [capabilities, setCapabilities] = createSignal<ProviderRuntimeCapabilities>(DEFAULT_CAPABILITIES)
  const [selectedHarnessId, setSelectedHarnessId] = createSignal<string | undefined>(undefined)
  let lastAppliedTarget: string | undefined
  const [loading, setLoading] = createSignal<boolean>(false)
  const [busy, setBusy] = createSignal<boolean>(false)
  const [rpcError, setRpcError] = createSignal<string | undefined>(undefined)
  const [pendingAuth, setPendingAuth] = createSignal<RuntimeAuthPending | undefined>(undefined)
  const [permissionDenies, setPermissionDenies] = createSignal<readonly ProviderPermissionDenyView[]>([])

  const [addingProvider, setAddingProvider] = createSignal(false)
  const [addTarget, setAddTarget] = createSignal("")
  const [addDisplayName, setAddDisplayName] = createSignal("")

  const scopeOptions = createMemo(() => {
    const server = activeServer()
    const projects = server?.data?.project?.list?.() ?? []
    return [
      { value: GLOBAL_SCOPE_VALUE, label: "All projects" },
      ...projects.map((proj) => ({
        value: proj.canonical,
        label: proj.name || proj.canonical,
      })),
    ]
  })

  const currentScope = createMemo<ProviderScope>(() => {
    const val = scopeValue()
    return val === GLOBAL_SCOPE_VALUE ? { kind: "global" } : { kind: "project", directory: val }
  })

  const scopePending = () => scopeKeyFor(activeServer()?.id, currentScope()) !== loadedScopeKey()

  const canAddHarness = () => capabilities().canAddHarness
  const canApplyUpdateFor = (p: ProviderSummaryView): boolean =>
    p.canApplyUpdate ?? capabilities().canApplyUpdate
  const canUpdateFromSourceFor = (p: ProviderSummaryView): boolean =>
    p.canUpdateFromSource ?? (capabilities().canUpdateFromSource && supportsFromSourceUi(p.harnessId))

  const selectedProvider = createMemo<ProviderSummaryView | undefined>(() => {
    const list = providers()
    if (list.length === 0) return undefined
    const currentId = selectedHarnessId()
    return (currentId !== undefined ? list.find((p) => p.harnessId === currentId) : undefined) ?? list[0]
  })

  const rpcClient = createMemo(() => {
    const server = activeServer()
    if (server === undefined || !server.connected || !server.compatible) return undefined
    try {
      return server.client.rpc(STEWARD_PROVIDER_RPC)
    } catch {
      return undefined
    }
  })

  let refreshSeq = 0
  const refresh = async (): Promise<void> => {
    const rpc = rpcClient()
    const scope = currentScope()
    const nextScopeKey = scopeKeyFor(activeServer()?.id, scope)
    const seq = ++refreshSeq
    if (rpc === undefined) {
      batch(() => {
        setProviders([])
        setCapabilities(DEFAULT_CAPABILITIES)
        setPermissionDenies(EMPTY_DENIES)
        setAddingProvider(false)
        setLoadedScope(scope)
        setLoadedScopeKey(nextScopeKey)
        setLoading(false)
      })
      return
    }
    setLoading(providers().length === 0)
    try {
      const res = await rpc["providers.list"]({ scope })
      if (seq !== refreshSeq) return
      const denyRes = typeof rpc["providers.permissions.listDenies"] === "function"
        ? await rpc["providers.permissions.listDenies"](denyFilterForScope(scope)).catch(() => ({ denies: EMPTY_DENIES }))
        : { denies: EMPTY_DENIES }
      if (seq !== refreshSeq) return
      const nextCaps = res.capabilities ?? DEFAULT_CAPABILITIES
      batch(() => {
        setRpcError(undefined)
        setHostLabel(res.hostLabel)
        setLastCheckedAt(res.lastCheckedAt)
        setProviders(res.providers)
        setCapabilities(nextCaps)
        if (!nextCaps.canAddHarness) setAddingProvider(false)
        setPermissionDenies(denyRes.denies)
        setLoadedScope(scope)
        setLoadedScopeKey(nextScopeKey)
        const targetMatch = matchTargetHarness(res.providers, props.target)
        if (targetMatch !== undefined && lastAppliedTarget !== props.target) {
          lastAppliedTarget = props.target
          setSelectedHarnessId(targetMatch)
        } else if (res.providers.length > 0 && !res.providers.some((p) => p.harnessId === selectedHarnessId())) {
          setSelectedHarnessId(targetMatch ?? res.providers[0]!.harnessId)
        }
      })
    } catch (cause) {
      if (seq !== refreshSeq) return
      const msg = formatRpcErrorText(cause)
      setRpcError(msg)
      if (providers().length > 0) {
        ctx.toast.show({ title: "Failed to refresh ACP harnesses", description: msg, variant: "error" })
      }
    } finally {
      if (seq === refreshSeq) setLoading(false)
    }
  }

  createEffect(() => {
    const target = props.target
    if (target === undefined || target.trim() === "") {
      lastAppliedTarget = undefined
      return
    }
    if (target === lastAppliedTarget) return
    const targetMatch = matchTargetHarness(providers(), target)
    if (targetMatch !== undefined) {
      lastAppliedTarget = target
      setSelectedHarnessId(targetMatch)
    }
  })

  createEffect(() => {
    const rpc = rpcClient()
    void currentScope()
    void untrack(() => refresh())
    if (rpc === undefined) return
    let unsubscribe = () => {}
    try {
      unsubscribe = rpc.events.on("providers.changed", () => {
        void refresh()
      })
    } catch {
      unsubscribe = () => {}
    }
    onCleanup(unsubscribe)
  })

  const runRpc = async (work: (rpc: NonNullable<ReturnType<typeof rpcClient>>) => Promise<void>): Promise<void> => {
    const rpc = rpcClient()
    if (rpc === undefined || busy() || scopePending()) return
    setBusy(true)
    try {
      await work(rpc)
    } catch (cause) {
      const msg = formatRpcErrorText(cause)
      setRpcError(msg)
      ctx.toast.show({ title: "ACP harness action failed", description: msg, variant: "error" })
    } finally {
      setBusy(false)
    }
  }

  const handleToggleEnabled = (p: ProviderSummaryView, enabled: boolean) =>
    void runRpc(async (rpc) => {
      await rpc["providers.setEnabled"]({ scope: currentScope(), harnessId: p.harnessId, enabled })
      await refresh()
    })

  const handleSetBinaryPath = (harnessId: string, binaryPath: string | null) =>
    runRpc(async (rpc) => {
      await rpc["providers.setBinaryPath"]({ scope: currentScope(), harnessId, binaryPath })
      ctx.toast.show({ title: "Binary path updated", variant: "success" })
      await refresh()
    })

  const handleSetBridgeMode = (harnessId: string, bridge: ProviderBridgeMode) =>
    runRpc(async (rpc) => {
      await rpc["providers.setBridgeMode"]({ scope: currentScope(), harnessId, bridge })
      await refresh()
    })

  const handleSetRuntimeVariant = (harnessId: string, runtimeVariant: "cli" | "language-server") =>
    runRpc(async (rpc) => {
      await rpc["providers.setRuntimeVariant"]({ scope: currentScope(), harnessId, runtimeVariant })
      await refresh()
    })

  const handleCheckUpdates = (harnessId?: string) =>
    runRpc(async (rpc) => {
      const res = await rpc["providers.checkUpdates"](harnessId === undefined ? {} : { harnessId })
      setLastCheckedAt(res.checkedAt)
      await refresh()
    })

  const handleApplyUpdate = (harnessId: string, fromSource?: boolean) =>
    runRpc(async (rpc) => {
      const targetProvider = providers().find((p) => p.harnessId === harnessId)
      if (targetProvider === undefined) return
      if (fromSource === true ? !canUpdateFromSourceFor(targetProvider) : !canApplyUpdateFor(targetProvider)) return
      const res = await rpc["providers.update"]({
        harnessId,
        ...(fromSource === undefined ? {} : { fromSource }),
      })
      ctx.toast.show({
        title: res.updateState.message ?? `Update ${res.updateState.status}`,
        variant: res.updateState.status === "error" ? "error" : "success",
      })
      await refresh()
    })

  const handleSetEnv = (input: {
    readonly envScope: ProviderEnvScope
    readonly key: string
    readonly value: string
    readonly isSecret: boolean
  }) =>
    runRpc(async (rpc) => {
      await rpc["providers.env.set"]({
        scope: currentScope(),
        envScope: input.envScope,
        key: input.key,
        value: input.value,
        isSecret: input.isSecret,
      })
      await refresh()
    })

  const handleRemoveEnv = (input: { readonly envScope: ProviderEnvScope; readonly key: string }) =>
    runRpc(async (rpc) => {
      await rpc["providers.env.remove"]({
        scope: currentScope(),
        envScope: input.envScope,
        key: input.key,
      })
      await refresh()
    })

  const handleAuthStart = (input: {
    readonly harnessId: string
    readonly methodId?: string
    readonly label?: string
    readonly apiKey?: string
    readonly isolatedProfile?: boolean
  }) =>
    runRpc(async (rpc) => {
      const started = await rpc["providers.auth.start"](input)
      if (started.status === "signed-in") {
        setPendingAuth(undefined)
        ctx.toast.show({ title: `Connected ${input.harnessId}`, variant: "success" })
        await refresh()
        return
      }
      setPendingAuth({
        attemptId: started.attemptId,
        harnessId: started.harnessId,
        mode: started.mode,
        ...(started.url === undefined ? {} : { url: started.url }),
        ...(started.instructions === undefined ? {} : { instructions: started.instructions }),
        ...(started.command === undefined ? {} : { command: started.command }),
        ...(started.copyCommand === undefined ? {} : { copyCommand: started.copyCommand }),
      })
    })

  const handleAuthComplete = (harnessId: string, attemptId: string, codeOrRedirect?: string) =>
    runRpc(async (rpc) => {
      const res = await rpc["providers.auth.complete"]({
        harnessId,
        attemptId,
        ...(codeOrRedirect === undefined || codeOrRedirect === "" ? {} : { codeOrRedirect }),
      })
      setPendingAuth(undefined)
      ctx.toast.show({ title: `Signed in as ${res.account.label}`, variant: "success" })
      await refresh()
    })

  const handleAuthCancel = (harnessId: string, attemptId?: string) =>
    runRpc(async (rpc) => {
      await rpc["providers.auth.cancel"]({
        harnessId,
        ...(attemptId === undefined ? {} : { attemptId }),
      })
      setPendingAuth(undefined)
    })

  const handleAuthSwitchAccount = (harnessId: string, accountId: string) =>
    runRpc(async (rpc) => {
      const res = await rpc["providers.auth.switchAccount"]({ harnessId, accountId })
      ctx.toast.show({ title: `Switched account to ${res.activeAccount.label}`, variant: "success" })
      await refresh()
    })

  const handleAuthRenameAccount = (harnessId: string, accountId: string, label: string) =>
    runRpc(async (rpc) => {
      const trimmed = label.trim()
      if (trimmed === "") return
      const res = await rpc["providers.auth.renameAccount"]({ harnessId, accountId, label: trimmed })
      ctx.toast.show({ title: `Renamed account to ${res.account.label}`, variant: "success" })
      await refresh()
    })

  const handleAuthLogout = (harnessId: string, accountId?: string) =>
    runRpc(async (rpc) => {
      await rpc["providers.auth.logout"]({
        harnessId,
        ...(accountId === undefined ? {} : { accountId }),
      })
      setPendingAuth(undefined)
      ctx.toast.show({ title: `Signed out of ${harnessId}`, variant: "default" })
      await refresh()
    })

  const handleClearDeny = (id: string) =>
    runRpc(async (rpc) => {
      await rpc["providers.permissions.clearDeny"]({ id })
      ctx.toast.show({ title: "Permission deny cleared", variant: "success" })
      await refresh()
    })

  const handleClearAllDenies = (harnessId: string) =>
    runRpc(async (rpc) => {
      const res = await rpc["providers.permissions.clearAllDenies"](denyFilterForScope(currentScope(), harnessId))
      ctx.toast.show({ title: `Cleared ${res.removedCount} permission deny rule(s)`, variant: "success" })
      await refresh()
    })

  const handleAddProvider = () => {
    if (!canAddHarness()) return
    void runRpc(async (rpc) => {
      const target = addTarget().trim()
      if (target === "") return
      const name = addDisplayName().trim()
      const res = await rpc["providers.add"]({
        scope: currentScope(),
        source: "registry",
        agentIdOrCommand: target,
        ...(name === "" ? {} : { displayName: name }),
      })
      setSelectedHarnessId(res.provider.harnessId)
      setAddingProvider(false)
      setAddTarget("")
      setAddDisplayName("")
      ctx.toast.show({ title: `Added ${res.provider.displayName}`, variant: "success" })
      await refresh()
    })
  }

  const hostSelectOptions = createMemo(() => {
    const list = availableServers()
    if (list.length === 0) return [{ value: "none", label: "No server" }]
    return list.map((s) => ({
      value: s.id,
      label: s.name || hostLabel(),
    }))
  })

  return (
    <ctx.ui.SettingsLayout
      title="ACP Harnesses"
      description="Configure ACP harnesses — auto-detected CLI binaries, OpenCode /connect and Steward-local multi-account sign-in, updates, and per-harness environment variables."
    >
      <div class="sacp-root">
        <div class="sacp-context-bar">
          <div class="sacp-context-controls">
            <span>Applying settings for</span>
            <ctx.ui.Select<string>
              label="Project scope"
              options={scopeOptions()}
              value={scopeValue()}
              disabled={busy() || rpcClient() === undefined}
              onChange={setScopeValue}
            />
            <span>on</span>
            <ctx.ui.Select<string>
              label="Host server"
              options={hostSelectOptions()}
              value={activeServer()?.id ?? "none"}
              disabled={availableServers().length <= 1}
              onChange={setSelectedServerId}
            />
          </div>
          <span class="sacp-auth-note">ACP harnesses · OpenCode /connect &amp; Steward-local accounts</span>
        </div>

        <Switch>
          <Match when={activeServer() === undefined}>
            <ctx.ui.SettingsSection title="Connection">
              <ctx.ui.SettingsRow
                title="No OpenCode server available"
                description="Connect to a local or remote OpenCode server to configure ACP harnesses."
              />
            </ctx.ui.SettingsSection>
          </Match>
          <Match when={activeServer() !== undefined && !activeServer()!.connected}>
            <ctx.ui.SettingsSection title="Connection">
              <ctx.ui.SettingsRow
                title={`${activeServer()!.name} is disconnected`}
                description="Reconnect the server before inspecting or updating ACP harness settings."
              />
            </ctx.ui.SettingsSection>
          </Match>
          <Match when={activeServer() !== undefined && !activeServer()!.compatible}>
            <ctx.ui.SettingsSection title="Connection">
              <ctx.ui.SettingsRow
                title={`${activeServer()!.name} is incompatible`}
                description="This server version does not match the desktop app's supported RPC contract."
              />
            </ctx.ui.SettingsSection>
          </Match>
          <Match when={rpcError() !== undefined && providers().length === 0}>
            <ctx.ui.SettingsSection title="ACP Harnesses">
              <ctx.ui.SettingsRow
                title="ACP harness control plane unavailable"
                description={rpcError()}
              >
                <ctx.ui.Button variant="neutral" size="small" onClick={() => void refresh()}>
                  Retry
                </ctx.ui.Button>
              </ctx.ui.SettingsRow>
            </ctx.ui.SettingsSection>
          </Match>
          <Match when={loading() && providers().length === 0}>
            <div style={{ display: "flex", "align-items": "center", gap: "8px", padding: "16px 0" }}>
              <ctx.ui.Loader size="normal" />
              <span>Loading ACP harnesses…</span>
            </div>
          </Match>
          <Match when={true}>
            <div class="sacp-toolbar">
              <div class="sacp-toolbar-left">
                <span class="sacp-toolbar-title">ACP Harnesses</span>
                <Show when={canAddHarness()}>
                  <ctx.ui.IconButton
                    icon="plus"
                    label="Add harness"
                    size="small"
                    disabled={busy() || scopePending()}
                    onClick={() => setAddingProvider((open) => !open)}
                  />
                </Show>
              </div>
              <div class="sacp-toolbar-right">
                <ctx.ui.Button
                  variant="ghost-muted"
                  size="small"
                  disabled={busy() || scopePending() || rpcClient() === undefined}
                  onClick={() => void handleCheckUpdates()}
                >
                  Check updates
                </ctx.ui.Button>
                <button
                  type="button"
                  class="sacp-checked-btn"
                  disabled={busy()}
                  onClick={() => void refresh()}
                  title="Refresh harness status"
                >
                  <ctx.ui.Icon name="refresh" size="small" />
                  <span>{formatRelativeChecked(lastCheckedAt(), "Checked ")}</span>
                </button>
              </div>
            </div>

            <div class="sacp-split">
              <div class="sacp-rail" role="listbox" aria-label="ACP Harnesses">
                <For each={providers()}>
                  {(p) => {
                    const isSelected = () => selectedProvider()?.harnessId === p.harnessId
                    return (
                      <div
                        role="option"
                        tabIndex={0}
                        aria-selected={isSelected()}
                        class={isSelected() ? "sacp-card sacp-card--active" : "sacp-card"}
                        onClick={() => setSelectedHarnessId(p.harnessId)}
                        onKeyDown={(ev) => {
                          if (ev.key === "Enter" || ev.key === " ") {
                            ev.preventDefault()
                            setSelectedHarnessId(p.harnessId)
                          }
                        }}
                      >
                        <div class="sacp-card-main">
                          <span class="sacp-card-icon">
                            <HarnessIcon harnessId={p.harnessId} />
                          </span>
                          <div class="sacp-card-body">
                            <div class="sacp-card-head">
                              <span class="sacp-card-name">{p.displayName}</span>
                              <span class="sacp-card-ver">{versionBadgeLabel(p)}</span>
                              <Show when={p.updateState.status === "available"}>
                                <ctx.ui.Tooltip value={`Update available: v${p.updateState.availableVersion ?? "new"}`}>
                                  <span class="sacp-update-badge" aria-label="Update available">↑</span>
                                </ctx.ui.Tooltip>
                              </Show>
                            </div>
                            <div class="sacp-card-status">
                              <span class="sacp-dot" style={{ background: statusDotColor(p) }} />
                              <span class="sacp-card-status-text">
                                {authStatusLabel(p, "detailed", harnessUiDescriptor(p.harnessId).fallbackAccountLabel?.detailed)}
                              </span>
                            </div>
                          </div>
                        </div>
                        <div onClick={(e) => e.stopPropagation()}>
                          <ctx.ui.Switch
                            label={`Enable ${p.displayName}`}
                            hideLabel
                            checked={p.enabled}
                            disabled={busy() || scopePending()}
                            onChange={(checked) => handleToggleEnabled(p, checked)}
                          />
                        </div>
                      </div>
                    )
                  }}
                </For>

                <Show when={canAddHarness()}>
                  <ctx.ui.Button
                    variant="ghost-muted"
                    size="small"
                    icon="plus-small"
                    disabled={busy() || scopePending()}
                    onClick={() => setAddingProvider((open) => !open)}
                  >
                    Add harness
                  </ctx.ui.Button>

                  <Show when={addingProvider()}>
                    <div class="sacp-add-drawer">
                      <div class="sacp-add-source" style={{ "font-size": "12px", opacity: 0.85 }}>
                        Source: ACP Registry (verified)
                      </div>
                      <ctx.ui.TextInput
                        label="ACP Registry agent ID"
                        placeholder="claude-acp"
                        value={addTarget()}
                        onInput={setAddTarget}
                      />
                      <ctx.ui.TextInput
                        label="Display name (optional)"
                        placeholder="Display name"
                        value={addDisplayName()}
                        onInput={setAddDisplayName}
                        onSubmit={handleAddProvider}
                      />
                      <div style={{ display: "flex", gap: "6px" }}>
                        <ctx.ui.Button
                          variant="contrast"
                          size="small"
                          disabled={busy() || scopePending() || addTarget().trim() === ""}
                          onClick={handleAddProvider}
                        >
                          Add
                        </ctx.ui.Button>
                        <ctx.ui.Button
                          variant="ghost-muted"
                          size="small"
                          onClick={() => setAddingProvider(false)}
                        >
                          Cancel
                        </ctx.ui.Button>
                      </div>
                    </div>
                  </Show>
                </Show>
              </div>

              <Show when={selectedProvider()}>
                {(provider) => (
                  <div class="sacp-detail-panel">
                    <ProvidersRuntimeSection
                      ctx={ctx}
                      provider={provider()}
                      scopeKey={loadedScopeKey()}
                      scopeKind={loadedScope().kind}
                      busy={busy() || scopePending()}
                      pendingAuth={pendingAuth()}
                      denies={permissionDenies().filter((d) => d.harnessId === provider().harnessId)}
                      canApplyUpdate={canApplyUpdateFor(provider())}
                      canUpdateFromSource={canUpdateFromSourceFor(provider())}
                      onSetBinaryPath={handleSetBinaryPath}
                      onSetBridgeMode={handleSetBridgeMode}
                      onSetRuntimeVariant={handleSetRuntimeVariant}
                      onCheckUpdates={(id) => handleCheckUpdates(id)}
                      onApplyUpdate={handleApplyUpdate}
                      onAuthStart={handleAuthStart}
                      onAuthComplete={handleAuthComplete}
                      onAuthCancel={handleAuthCancel}
                      onAuthSwitchAccount={handleAuthSwitchAccount}
                      onAuthRenameAccount={handleAuthRenameAccount}
                      onAuthLogout={handleAuthLogout}
                      onClearDeny={handleClearDeny}
                      onClearAllDenies={handleClearAllDenies}
                    />
                    <ProvidersEnvSection
                      ctx={ctx}
                      provider={provider()}
                      scopeKey={loadedScopeKey()}
                      busy={busy() || scopePending()}
                      onSetEnv={handleSetEnv}
                      onRemoveEnv={handleRemoveEnv}
                    />
                  </div>
                )}
              </Show>
            </div>
          </Match>
        </Switch>
      </div>
    </ctx.ui.SettingsLayout>
  )
}
