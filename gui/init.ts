const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const RPC_ID = "hmoc-steward.providers"
const SETTINGS_PAGE_ID = "steward-acp-harnesses"
const RUNTIME_ENTRY_ID = "steward-acp-harnesses-runtime"
const ENV_ENTRY_ID = "steward-acp-harnesses-env"
const ENTRY_IDS: readonly string[] = [SETTINGS_PAGE_ID, RUNTIME_ENTRY_ID, ENV_ENTRY_ID]
const COMMAND_ID = "acp-harnesses"
const GLOBAL_SCOPE = "__global__"
const CONNECT_GUARD = "Managed via OpenCode /connect. Disconnect this account in OpenCode /connect or Settings AccountMenu."
type Scope = { readonly kind: "global" } | { readonly kind: "project"; readonly directory: string }
type EnvScope = { readonly kind: "harness"; readonly harnessId: string } | { readonly kind: "shared-global" }
type BridgeMode = boolean | "same-provider" | "same-provider-auto"
type ConfigSource = "declarative" | "project-kv" | "global-kv" | "default"
type ConfigSources = { readonly enabled: ConfigSource; readonly binaryPath: ConfigSource; readonly bridgeMode: ConfigSource; readonly runtimeVariant: ConfigSource }
type Account = { readonly accountId: string; readonly label: string; readonly active: boolean; readonly recordedAt: string; readonly ownership: "opencode-connect" | "steward-local" }
type EnvEntry = { readonly key: string; readonly scope: EnvScope; readonly value: string | null; readonly isSecret: boolean; readonly hasValue: boolean; readonly updatedAt?: string }
type UpdateState = { readonly status: string; readonly availableVersion?: string; readonly lastCheckedAt?: string; readonly message?: string }
type Provider = {
  readonly harnessId: string; readonly providerId: string; readonly displayName: string; readonly version: string | null
  readonly enabled: boolean; readonly binaryPath: string | null; readonly declarativeBinaryPath?: string | null; readonly detectedBinaryPath: string | null; readonly bridgeMode: BridgeMode
  readonly configSources?: ConfigSources; readonly authKind: string; readonly authStatus: string; readonly accounts: readonly Account[]; readonly env: readonly EnvEntry[]; readonly updateState: UpdateState
  readonly runtimeVariant?: "cli" | "language-server"; readonly canApplyUpdate?: boolean; readonly canUpdateFromSource?: boolean
}
type Deny = { readonly id: string; readonly harnessId: string; readonly projectRoot: string; readonly accountId: string; readonly action: string; readonly resource: string; readonly createdAt: string; readonly updatedAt: string }
type Capabilities = { readonly canAddHarness: boolean; readonly canApplyUpdate: boolean; readonly canUpdateFromSource: boolean }
type PendingAuth = { readonly attemptId: string; readonly harnessId: string; readonly mode: string; readonly url?: string; readonly instructions?: string; readonly copyCommand?: string }
type SelectOption = { readonly value: string; readonly label: string }
interface GuiState {
  loading: boolean; busy: boolean; error: string | undefined; hostLabel: string; lastCheckedAt: string | null; providers: readonly Provider[]
  capabilities: Capabilities; denies: readonly Deny[]; selectedHarnessId: string | undefined; pendingAuth: PendingAuth | undefined
  lastTarget: string | undefined; focusedEntry: string | undefined; confirmSignOutKey: string | null
  scopeValue: string; authMethod: string | undefined; renameTargetId: string | undefined; envScopeValue: string; envSecret: boolean
}
const NO_CAPABILITIES: Capabilities = { canAddHarness: false, canApplyUpdate: false, canUpdateFromSource: false }
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const isStr = (value: unknown): value is string => typeof value === "string"
const optStr = (value: unknown): string | undefined => (isStr(value) ? value : undefined)
const nullOrStr = (value: unknown): string | null => (value === null || isStr(value) ? value : null)
const errorText = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))
const isBridgeMode = (value: unknown): value is BridgeMode => value === true || value === false || value === "same-provider" || value === "same-provider-auto"
const parseEnvScope = (value: unknown): EnvScope | undefined => (!isRecord(value) ? undefined : value.kind === "shared-global" ? { kind: "shared-global" } : value.kind === "harness" && isStr(value.harnessId) && value.harnessId.trim() !== "" ? { kind: "harness", harnessId: value.harnessId } : undefined)
const parseAccount = (value: unknown): Account | undefined => {
  if (!isRecord(value) || !isStr(value.accountId) || !isStr(value.label) || !isStr(value.recordedAt) || typeof value.active !== "boolean") return undefined
  const ownership = value.ownership === "opencode-connect" ? "opencode-connect" : value.ownership === "steward-local" ? "steward-local" : undefined
  return ownership === undefined ? undefined : { accountId: value.accountId, label: value.label, active: value.active, recordedAt: value.recordedAt, ownership }
}
const parseEnvEntry = (value: unknown): EnvEntry | undefined => {
  if (!isRecord(value) || !isStr(value.key) || typeof value.isSecret !== "boolean" || typeof value.hasValue !== "boolean") return undefined
  const scope = parseEnvScope(value.scope), updatedAt = optStr(value.updatedAt); return scope === undefined ? undefined : { key: value.key, scope, value: nullOrStr(value.value), isSecret: value.isSecret, hasValue: value.hasValue, ...(updatedAt === undefined ? {} : { updatedAt }) }
}
const parseUpdateState = (value: unknown): UpdateState => {
  if (!isRecord(value) || !isStr(value.status)) return { status: "idle" }
  const availableVersion = optStr(value.availableVersion), lastCheckedAt = optStr(value.lastCheckedAt), message = optStr(value.message)
  return { status: value.status, ...(availableVersion === undefined ? {} : { availableVersion }), ...(lastCheckedAt === undefined ? {} : { lastCheckedAt }), ...(message === undefined ? {} : { message }) }
}
const parseConfigSource = (value: unknown): ConfigSource | undefined => (value === "declarative" || value === "project-kv" || value === "global-kv" || value === "default" ? value : undefined)
const parseConfigSources = (value: unknown): ConfigSources | undefined => {
  if (!isRecord(value)) return undefined
  const enabled = parseConfigSource(value.enabled), binaryPath = parseConfigSource(value.binaryPath), bridgeMode = parseConfigSource(value.bridgeMode), runtimeVariant = parseConfigSource(value.runtimeVariant)
  return enabled && binaryPath && bridgeMode && runtimeVariant ? { enabled, binaryPath, bridgeMode, runtimeVariant } : undefined
}
const parseProvider = (value: unknown): Provider | undefined => {
  if (!isRecord(value) || !isStr(value.harnessId) || !isStr(value.providerId) || !isStr(value.displayName)) return undefined
  const accounts = Array.isArray(value.accounts) ? value.accounts.map(parseAccount).filter((entry): entry is Account => entry !== undefined) : []
  const env = Array.isArray(value.env) ? value.env.map(parseEnvEntry).filter((entry): entry is EnvEntry => entry !== undefined) : []
  const runtimeVariant = value.runtimeVariant === "cli" || value.runtimeVariant === "language-server" ? value.runtimeVariant : undefined
  const declarativeBinaryPath = value.declarativeBinaryPath === undefined ? undefined : nullOrStr(value.declarativeBinaryPath), configSources = parseConfigSources(value.configSources)
  return {
    harnessId: value.harnessId, providerId: value.providerId, displayName: value.displayName, version: nullOrStr(value.version),
    enabled: typeof value.enabled === "boolean" ? value.enabled : true, binaryPath: nullOrStr(value.binaryPath), detectedBinaryPath: nullOrStr(value.detectedBinaryPath),
    bridgeMode: isBridgeMode(value.bridgeMode) ? value.bridgeMode : true, authKind: isStr(value.authKind) ? value.authKind : "external",
    authStatus: isStr(value.authStatus) ? value.authStatus : "unknown", accounts, env, updateState: parseUpdateState(value.updateState),
    ...(declarativeBinaryPath === undefined ? {} : { declarativeBinaryPath }), ...(configSources === undefined ? {} : { configSources }),
    ...(runtimeVariant === undefined ? {} : { runtimeVariant }),
    ...(typeof value.canApplyUpdate === "boolean" ? { canApplyUpdate: value.canApplyUpdate } : {}),
    ...(typeof value.canUpdateFromSource === "boolean" ? { canUpdateFromSource: value.canUpdateFromSource } : {}),
  }
}
const parseDeny = (value: unknown): Deny | undefined => {
  if (!isRecord(value)) return undefined
  const { id, harnessId, projectRoot, accountId, action, resource, createdAt, updatedAt } = value
  if (!isStr(id) || !isStr(harnessId) || !isStr(projectRoot) || !isStr(accountId) || !isStr(action) || !isStr(resource) || !isStr(createdAt) || !isStr(updatedAt)) return undefined
  return { id, harnessId, projectRoot, accountId, action, resource, createdAt, updatedAt }
}
const parseCapabilities = (value: unknown): Capabilities =>
  !isRecord(value) ? NO_CAPABILITIES : { canAddHarness: value.canAddHarness === true, canApplyUpdate: value.canApplyUpdate === true, canUpdateFromSource: value.canUpdateFromSource === true }
const rpcAvailable = (ctx: WindowContext): boolean => {
  try { const server = ctx.GetService("Server"); return server !== undefined && typeof server.RpcAsync === "function" } catch { return false }
}
const callRpc = async <T>(ctx: WindowContext, method: string, input: unknown): Promise<T> => {
  const server = ctx.GetService("Server")
  const response = input === undefined ? await server.RpcAsync<T, undefined>(RPC_ID, method) : await server.RpcAsync<T, unknown>(RPC_ID, method, input)
  if (!response.ok) throw new Error(response.error ?? (response.text.trim() === "" ? `RPC ${method} failed (${response.status})` : response.text))
  if (response.json === undefined) throw new Error(`RPC ${method} returned no JSON payload`)
  return response.json
}
const notifyError = (ctx: WindowContext, message: string): void => {
  try { ctx.GetService("Toast").Error("ACP Harnesses", message) } catch {}
}
const openSettings = (ctx: WindowContext): void => {
  try { const layout = ctx.GetService("Layout"); if (layout !== undefined && typeof layout.OpenSettings === "function") layout.OpenSettings(SETTINGS_PAGE_ID) } catch {}
}
const scopeOptions = (ctx: WindowContext): SelectOption[] => {
  const options: SelectOption[] = [{ value: GLOBAL_SCOPE, label: "All projects" }]
  const seen = new Set<string>()
  const add = (directory: string | undefined): void => {
    if (directory === undefined || directory === "" || seen.has(directory)) return
    seen.add(directory); options.push({ value: directory, label: directory })
  }
  try {
    const sessions = ctx.GetService("Sessions"), routed = sessions.Routed()
    if (routed !== null) add(routed.directory)
    for (const session of sessions.List()) add(session.directory)
  } catch {}
  return options
}
const bridgeToSelect = (mode: BridgeMode): string => (mode === true ? "cross-provider" : mode === false ? "disabled" : mode === "same-provider-auto" ? "same-provider-auto" : "same-provider")
const selectToBridge = (value: string): BridgeMode | undefined => (value === "cross-provider" ? true : value === "disabled" ? false : value === "same-provider" || value === "same-provider-auto" ? value : undefined)
const defaultAuthMethod = (provider: Provider): string =>
  provider.authKind === "api-key" ? "api-key" : provider.authKind === "command" ? "command" : provider.authKind === "oauth-personal" ? "oauth-personal" : provider.authKind === "oauth-browser" ? "oauth" : "external"
const statusVariant = (status: string): "success" | "danger" | "warning" => (status === "signed-in" || status === "external" ? "success" : status === "signed-out" ? "danger" : "warning")
const focusedRow = (focused: boolean, control: UiNode): UiNode =>
  focused ? ui.col({ gap: 6 }, [ui.badge({ text: "Focused section", variant: "subtle" }), control]) : control
const signOutAccount = (provider: Provider, target: Account | undefined): Account | undefined =>
  target ?? provider.accounts.find((entry) => entry.active) ?? provider.accounts[0]
const signOutKey = (provider: Provider, target: Account | undefined): string => `${provider.harnessId}:${signOutAccount(provider, target)?.accountId ?? ""}`
const setupWindow = (ctx: WindowContext): void => {
  if (typeof ctx?.AddSettingsPage !== "function") return
  const redraw = ctx.CreateSignal<[]>()
  const state: GuiState = {
    loading: false, busy: false, error: undefined, hostLabel: "local", lastCheckedAt: null, providers: [], capabilities: NO_CAPABILITIES, denies: [],
    selectedHarnessId: undefined, pendingAuth: undefined, lastTarget: undefined, focusedEntry: undefined, confirmSignOutKey: null,
    scopeValue: GLOBAL_SCOPE, authMethod: undefined, renameTargetId: undefined, envScopeValue: "harness", envSecret: false,
  }
  const binaryEditor = ctx.CreateEditor(), envKeyEditor = ctx.CreateEditor(), envValueEditor = ctx.CreateEditor()
  const authCodeEditor = ctx.CreateEditor(), apiKeyEditor = ctx.CreateEditor(), accountLabelEditor = ctx.CreateEditor()
  const renameEditor = ctx.CreateEditor(), addTargetEditor = ctx.CreateEditor(), addDisplayEditor = ctx.CreateEditor()
  let syncedBinaryKey: string | undefined
  let initialLoadStarted = false
  let refreshSeq = 0
  const currentScope = (): Scope => (state.scopeValue === GLOBAL_SCOPE ? { kind: "global" } : { kind: "project", directory: state.scopeValue })
  const selectedProvider = (): Provider | undefined => state.providers.find((provider) => provider.harnessId === state.selectedHarnessId) ?? state.providers[0]
  const resetInteraction = (): void => {
    envKeyEditor.SetText(""); envValueEditor.SetText(""); state.envSecret = false; state.envScopeValue = "harness"; state.confirmSignOutKey = null
  }
  const syncBinaryEditor = (provider: Provider | undefined): void => {
    if (provider === undefined) return
    const key = `${provider.harnessId}\u0000${provider.binaryPath ?? ""}`
    if (key === syncedBinaryKey) return
    syncedBinaryKey = key
    binaryEditor.SetText(provider.binaryPath ?? "")
  }
  const applySelection = (harnessId: string): void => {
    const changed = state.selectedHarnessId !== harnessId
    state.selectedHarnessId = harnessId; state.authMethod = undefined; state.renameTargetId = undefined
    if (changed) resetInteraction()
    syncBinaryEditor(state.providers.find((entry) => entry.harnessId === harnessId))
  }
  const selectProvider = (harnessId: string): void => { applySelection(harnessId); redraw.Fire() }
  const refresh = async (): Promise<void> => {
    const seq = (refreshSeq += 1)
    if (!rpcAvailable(ctx)) { state.loading = false; state.error = "ACP harness RPC is unavailable in this window."; redraw.Fire(); return }
    state.loading = true; redraw.Fire()
    try {
      const scope = currentScope(), listed = await callRpc<unknown>(ctx, "providers.list", { scope })
      if (seq !== refreshSeq) return
      const rawProviders = isRecord(listed) && Array.isArray(listed.providers) ? listed.providers : []
      const providers = rawProviders.map(parseProvider).filter((entry): entry is Provider => entry !== undefined)
      let denies: readonly Deny[] = []
      try {
        const listedDenies = await callRpc<unknown>(ctx, "providers.permissions.listDenies", { scope, ...(scope.kind === "project" ? { projectRoot: scope.directory } : {}) })
        if (seq !== refreshSeq) return
        denies = isRecord(listedDenies) && Array.isArray(listedDenies.denies) ? listedDenies.denies.map(parseDeny).filter((entry): entry is Deny => entry !== undefined) : []
      } catch { denies = [] }
      if (seq !== refreshSeq) return
      state.providers = providers; state.denies = denies
      state.hostLabel = isRecord(listed) && isStr(listed.hostLabel) ? listed.hostLabel : "local"
      state.lastCheckedAt = isRecord(listed) && isStr(listed.lastCheckedAt) ? listed.lastCheckedAt : null
      state.capabilities = parseCapabilities(isRecord(listed) ? listed.capabilities : undefined)
      state.error = undefined
      if (state.selectedHarnessId === undefined || !providers.some((entry) => entry.harnessId === state.selectedHarnessId)) {
        state.selectedHarnessId = providers[0]?.harnessId; state.authMethod = undefined; state.renameTargetId = undefined; resetInteraction()
      }
      syncBinaryEditor(selectedProvider())
    } catch (cause) { if (seq === refreshSeq) state.error = errorText(cause) } finally { if (seq === refreshSeq) { state.loading = false; redraw.Fire() } }
  }
  const fail = (message: string): void => { state.error = message; notifyError(ctx, message); redraw.Fire() }
  const runAction = async (work: () => Promise<void>): Promise<void> => {
    if (state.busy) return
    state.busy = true; state.error = undefined; redraw.Fire()
    try { await work() } catch (cause) { state.error = errorText(cause); notifyError(ctx, state.error) } finally { state.busy = false; redraw.Fire() }
  }
  const mutate = (method: string, input: unknown): Promise<void> => runAction(async () => { await callRpc<unknown>(ctx, method, input); await refresh() })
  const canApplyUpdateFor = (provider: Provider): boolean => state.capabilities.canApplyUpdate && (provider.canApplyUpdate ?? true)
  const canUpdateFromSourceFor = (provider: Provider): boolean => state.capabilities.canUpdateFromSource && provider.authKind !== "external" && provider.canUpdateFromSource === true
  const setBridgeMode = (provider: Provider, value: string): Promise<void> => {
    const bridge = selectToBridge(value)
    return bridge === undefined ? Promise.resolve(fail("Invalid bridge mode selection.")) : mutate("providers.setBridgeMode", { scope: currentScope(), harnessId: provider.harnessId, bridge })
  }
  const setRuntimeVariant = (provider: Provider, value: string): Promise<void> =>
    value === "cli" || value === "language-server" ? mutate("providers.setRuntimeVariant", { scope: currentScope(), harnessId: provider.harnessId, runtimeVariant: value }) : Promise.resolve(fail("Invalid runtime variant selection."))
  const checkUpdates = (harnessId?: string): Promise<void> => runAction(async () => {
    const result = await callRpc<unknown>(ctx, "providers.checkUpdates", harnessId === undefined ? {} : { harnessId })
    if (isRecord(result) && isStr(result.checkedAt)) state.lastCheckedAt = result.checkedAt
    if (isRecord(result) && isRecord(result.updates)) {
      const updates = result.updates
      state.providers = state.providers.map((provider) => {
        const next = updates[provider.harnessId]
        return next === undefined ? provider : { ...provider, updateState: parseUpdateState(next) }
      })
    }
    redraw.Fire()
  })
  const applyUpdate = (provider: Provider, fromSource: boolean): Promise<void> => {
    if (!canApplyUpdateFor(provider)) return Promise.resolve(fail(`No verified update artifact is configured for "${provider.harnessId}".`))
    if (fromSource && !canUpdateFromSourceFor(provider)) return Promise.resolve(fail(`From-source updates are not available for "${provider.harnessId}".`))
    return mutate("providers.update", { harnessId: provider.harnessId, ...(fromSource ? { fromSource: true } : {}) })
  }
  const startAuth = (provider: Provider, method: string): Promise<void> => {
    const label = accountLabelEditor.Text().trim()
    if (method === "api-key") {
      const apiKey = apiKeyEditor.Text().trim()
      if (apiKey === "") return Promise.resolve(fail("API key is required."))
      return runAction(async () => {
        await callRpc<unknown>(ctx, "providers.auth.start", { harnessId: provider.harnessId, methodId: "api-key", apiKey, isolatedProfile: true, ...(label === "" ? {} : { label }) })
        apiKeyEditor.SetText(""); accountLabelEditor.SetText(""); await refresh()
      })
    }
    return runAction(async () => {
      const result = await callRpc<unknown>(ctx, "providers.auth.start", { harnessId: provider.harnessId, ...(method === "oauth" ? {} : { methodId: method }), isolatedProfile: true, ...(label === "" ? {} : { label }) })
      accountLabelEditor.SetText("")
      const status = isRecord(result) && isStr(result.status) ? result.status : ""
      const attemptId = isRecord(result) && isStr(result.attemptId) ? result.attemptId : ""
      if (status === "signed-in") { state.pendingAuth = undefined; await refresh(); return }
      if (attemptId === "") throw new Error("Sign-in did not return an attempt id.")
      const url = isRecord(result) ? optStr(result.url) : undefined, instructions = isRecord(result) ? optStr(result.instructions) : undefined
      const copyCommand = isRecord(result) ? optStr(result.copyCommand) : undefined, mode = isRecord(result) && isStr(result.mode) ? result.mode : "auto"
      state.pendingAuth = { attemptId, harnessId: provider.harnessId, mode, ...(url === undefined ? {} : { url }), ...(instructions === undefined ? {} : { instructions }), ...(copyCommand === undefined ? {} : { copyCommand }) }
    })
  }
  const completeAuth = (provider: Provider, pending: PendingAuth): Promise<void> => {
    const code = authCodeEditor.Text().trim()
    if (pending.mode === "code" && code === "") return Promise.resolve(fail("Authorization code is required."))
    return runAction(async () => {
      await callRpc<unknown>(ctx, "providers.auth.complete", { harnessId: provider.harnessId, attemptId: pending.attemptId, ...(pending.mode === "code" ? { codeOrRedirect: code } : {}) })
      authCodeEditor.SetText(""); state.pendingAuth = undefined; await refresh()
    })
  }
  const cancelAuth = (provider: Provider, pending: PendingAuth): Promise<void> => runAction(async () => {
    await callRpc<unknown>(ctx, "providers.auth.cancel", { harnessId: provider.harnessId, attemptId: pending.attemptId })
    authCodeEditor.SetText(""); state.pendingAuth = undefined
  })
  const beginSignOut = (provider: Provider, target: Account | undefined): Promise<void> => {
    if (signOutAccount(provider, target)?.ownership === "opencode-connect") return Promise.resolve(fail(CONNECT_GUARD))
    state.confirmSignOutKey = signOutKey(provider, target); redraw.Fire(); return Promise.resolve()
  }
  const cancelSignOut = (): void => { state.confirmSignOutKey = null; redraw.Fire() }
  const logout = (provider: Provider, target: Account | undefined): Promise<void> => {
    const account = signOutAccount(provider, target)
    if (account?.ownership === "opencode-connect") return Promise.resolve(fail(CONNECT_GUARD))
    state.confirmSignOutKey = null; return mutate("providers.auth.logout", { harnessId: provider.harnessId, ...(account === undefined ? {} : { accountId: account.accountId }) })
  }
  const renameAccount = (provider: Provider, accountId: string): Promise<void> => {
    const label = renameEditor.Text().trim()
    if (label === "") return Promise.resolve(fail("Account label is required."))
    return runAction(async () => {
      await callRpc<unknown>(ctx, "providers.auth.renameAccount", { harnessId: provider.harnessId, accountId, label })
      renameEditor.SetText(""); state.renameTargetId = undefined; await refresh()
    })
  }
  const saveEnv = (provider: Provider): Promise<void> => {
    const key = envKeyEditor.Text().trim()
    if (key === "") return Promise.resolve(fail("Variable name is required."))
    const envScope: EnvScope = state.envScopeValue === "shared-global" ? { kind: "shared-global" } : { kind: "harness", harnessId: provider.harnessId }
    return runAction(async () => {
      await callRpc<unknown>(ctx, "providers.env.set", { scope: currentScope(), envScope, key, value: envValueEditor.Text(), isSecret: state.envSecret })
      envKeyEditor.SetText(""); envValueEditor.SetText(""); state.envSecret = false; await refresh()
    })
  }
  const saveBinaryPath = (provider: Provider, clear: boolean): Promise<void> => {
    const trimmed = clear ? "" : binaryEditor.Text().trim()
    return runAction(async () => {
      await callRpc<unknown>(ctx, "providers.setBinaryPath", { scope: currentScope(), harnessId: provider.harnessId, binaryPath: trimmed === "" ? null : trimmed })
      syncedBinaryKey = undefined; await refresh()
    })
  }
  const addProvider = (): Promise<void> => {
    if (!state.capabilities.canAddHarness) return Promise.resolve(fail("Adding harnesses is not available in this host."))
    const target = addTargetEditor.Text().trim(), displayName = addDisplayEditor.Text().trim()
    if (target === "") return Promise.resolve(fail("Registry agent id or command is required."))
    return runAction(async () => {
      await callRpc<unknown>(ctx, "providers.add", { scope: currentScope(), source: "registry", agentIdOrCommand: target, ...(displayName === "" ? {} : { displayName }) })
      addTargetEditor.SetText(""); addDisplayEditor.SetText(""); await refresh()
    })
  }
  const clearAllDenies = (provider: Provider | undefined): Promise<void> =>
    mutate("providers.permissions.clearAllDenies", { scope: currentScope(), ...(currentScope().kind === "project" ? { projectRoot: state.scopeValue } : {}), ...(provider === undefined ? {} : { harnessId: provider.harnessId }) })
  const applyTarget = (target: string | undefined): void => {
    const trimmed = target?.trim() ?? ""
    if (trimmed === "") { state.lastTarget = undefined; state.focusedEntry = undefined; return }
    if (trimmed === state.lastTarget) return
    if (ENTRY_IDS.includes(trimmed)) { state.lastTarget = trimmed; state.focusedEntry = trimmed; return }
    const match = state.providers.find((provider) => provider.harnessId === trimmed || provider.providerId === trimmed)
    if (match === undefined) return
    state.lastTarget = trimmed; state.focusedEntry = undefined; applySelection(match.harnessId)
  }
  const runtimeRow = (view: View, provider: Provider): UiNode => {
    const disabled = state.busy || !rpcAvailable(ctx)
    const activeAccount = provider.accounts.find((account) => account.active) ?? provider.accounts[0]
    const pendingAuth = state.pendingAuth
    const pending = pendingAuth !== undefined && pendingAuth.harnessId === provider.harnessId ? pendingAuth : undefined
    const method = state.authMethod ?? defaultAuthMethod(provider)
    const declarativeBin = (provider.configSources === undefined || provider.configSources.binaryPath === "declarative") && provider.declarativeBinaryPath ? provider.declarativeBinaryPath : null
    const children: UiNode[] = [
      ui.row({ gap: 8 }, [
        ui.text(provider.displayName), ui.badge({ text: provider.version !== null ? `v${provider.version}` : provider.binaryPath !== null || declarativeBin !== null || provider.detectedBinaryPath !== null ? "custom" : "not installed", variant: "neutral" }),
        ui.badge({ text: provider.authStatus === "signed-in" || provider.authStatus === "external" ? "authenticated" : provider.authStatus === "signed-out" ? "not authenticated" : "status unknown", variant: statusVariant(provider.authStatus) }),
        ui.badge({ text: provider.providerId, variant: "subtle" }),
      ]),
      ui.text(provider.binaryPath === null && declarativeBin !== null ? `Binary: opencode.json (${declarativeBin})` : provider.detectedBinaryPath !== null ? `Detected binary: ${provider.detectedBinaryPath}` : "No binary detected on PATH."),
      ui.row({ gap: 8 }, [ui.text("Enabled"), ui.switch({ label: "Enable harness", checked: provider.enabled, disabled, onChange: view.Handler((event) => runAction(async () => {
        await callRpc<unknown>(ctx, "providers.setEnabled", { scope: currentScope(), harnessId: provider.harnessId, enabled: event.checked === true })
        await refresh()
      })) })]),
      ui.row({ gap: 8 }, [ui.text("Bridge mode"), ui.select({ label: "Bridge mode", value: bridgeToSelect(provider.bridgeMode), disabled, options: [
        { value: "cross-provider", label: "Cross-provider" }, { value: "same-provider", label: "Same-provider" },
        { value: "same-provider-auto", label: "Same-provider (auto)" }, { value: "disabled", label: "Disabled" },
      ], onChange: view.Handler((event) => setBridgeMode(provider, event.value ?? "")) })]),
      ...(provider.runtimeVariant === undefined ? [] : [ui.row({ gap: 8 }, [ui.text("Runtime variant"), ui.select({ label: "Runtime variant", value: provider.runtimeVariant, disabled, options: [{ value: "cli", label: "CLI" }, { value: "language-server", label: "Language server" }], onChange: view.Handler((event) => setRuntimeVariant(provider, event.value ?? "")) })])]),
      ui.col({ gap: 6 }, [
        ui.text("Binary path"), ui.field({ label: "Binary path", editor: binaryEditor, placeholder: "/path/to/harness-binary", disabled }),
        ui.row({ gap: 8 }, [ui.button({ text: "Save binary path", disabled, onPress: view.Handler(() => saveBinaryPath(provider, false)) }), ui.button({ text: "Clear binary path", disabled, onPress: view.Handler(() => saveBinaryPath(provider, true)) })]),
      ]),
    ]
    if (provider.accounts.length > 0) {
      const accountRows: UiNode[] = []
      for (const account of provider.accounts) {
        accountRows.push(ui.row({ gap: 8 }, [
          ui.text(`${account.active ? "●" : "○"} ${account.label}`), ui.badge({ text: account.ownership === "opencode-connect" ? "OpenCode /connect" : "Steward local", variant: "subtle" }),
          ...(account.ownership === "steward-local" ? [
            ui.button({ text: state.renameTargetId === account.accountId ? "Cancel rename" : `Rename ${account.label}`, disabled, onPress: view.Handler(() => {
              state.renameTargetId = state.renameTargetId === account.accountId ? undefined : account.accountId; renameEditor.SetText(account.label); redraw.Fire()
            }) }),
            ...(state.confirmSignOutKey === signOutKey(provider, account)
              ? [
                  ui.button({ text: "Confirm sign out", disabled, onPress: view.Handler(() => logout(provider, account)) }),
                  ui.button({ text: "Cancel", disabled, onPress: view.Handler(() => cancelSignOut()) }),
                ]
              : [ui.button({ text: `Sign out ${account.label}`, disabled, onPress: view.Handler(() => beginSignOut(provider, account)) })]),
          ] : []),
        ]))
        if (state.renameTargetId === account.accountId) accountRows.push(ui.col({ gap: 6 }, [
          ui.field({ label: "Account label", editor: renameEditor, placeholder: "Account label", disabled }), ui.button({ text: "Save name", disabled, onPress: view.Handler(() => renameAccount(provider, account.accountId)) }),
        ]))
      }
      children.push(ui.col({ gap: 6 }, [
        ui.text(`Accounts (${provider.accounts.length})`),
        ui.select({ label: "Active account", value: activeAccount?.accountId ?? "", disabled, options: provider.accounts.map((account) => ({
          value: account.accountId, label: `${account.label} (${account.ownership === "opencode-connect" ? "OpenCode /connect" : "Steward local"})`,
        })), onChange: view.Handler((event) => {
          const accountId = event.value ?? ""
          return accountId === "" || accountId === activeAccount?.accountId ? Promise.resolve() : mutate("providers.auth.switchAccount", { harnessId: provider.harnessId, accountId })
        }) }),
        ...accountRows,
        ...(activeAccount?.ownership === "opencode-connect"
          ? [ui.text(CONNECT_GUARD)]
          : state.confirmSignOutKey === signOutKey(provider, undefined)
            ? [
                ui.button({ text: "Confirm sign out", disabled, onPress: view.Handler(() => logout(provider, undefined)) }),
                ui.button({ text: "Cancel", disabled, onPress: view.Handler(() => cancelSignOut()) }),
              ]
            : [ui.button({ text: "Sign out", disabled, onPress: view.Handler(() => beginSignOut(provider, undefined)) })]),
      ]))
    }
    children.push(ui.col({ gap: 6 }, [
      ui.text("Sign-in"),
      ui.select({ label: "Sign-in method", value: method, disabled, options: [
        { value: "oauth-personal", label: "OAuth (personal)" }, { value: "oauth", label: "OAuth" }, { value: "api-key", label: "API key" },
        { value: "command", label: "CLI command" }, { value: "external", label: "External CLI session" },
      ], onChange: view.Handler((event) => {
        state.authMethod = event.value ?? defaultAuthMethod(provider)
        redraw.Fire()
      }) }),
      ui.field({ label: "New account label", editor: accountLabelEditor, placeholder: "Optional account label", disabled }),
      ...(method === "api-key" ? [ui.field({ label: "API key", editor: apiKeyEditor, placeholder: "API key", secure: true, disabled }), ui.button({ text: "Sign in with API key", disabled, onPress: view.Handler(() => startAuth(provider, "api-key")) })] : [ui.button({ text: provider.authStatus === "signed-in" ? "Add / Reconnect" : "Connect", disabled, onPress: view.Handler(() => startAuth(provider, method)) })]),
      ...(pending === undefined ? [] : [
        ui.text(pending.instructions ?? pending.copyCommand ?? pending.url ?? `Pending sign-in (${pending.mode})`),
        ...(pending.url === undefined ? [] : [ui.text(pending.url)]),
        ...(pending.mode === "code" ? [ui.field({ label: "Authorization code", editor: authCodeEditor, placeholder: "Authorization code", disabled })] : []),
        ui.row({ gap: 8 }, [ui.button({ text: "Complete sign-in", disabled, onPress: view.Handler(() => completeAuth(provider, pending)) }), ui.button({ text: "Cancel sign-in", disabled, onPress: view.Handler(() => cancelAuth(provider, pending)) })]),
      ]),
    ]))
    children.push(ui.col({ gap: 6 }, [
      ui.row({ gap: 8 }, [
        ui.text(`Updates: ${provider.updateState.status}${provider.updateState.availableVersion === undefined ? "" : ` (${provider.updateState.availableVersion})`}`),
        ui.button({ text: "Check updates", disabled, onPress: view.Handler(() => checkUpdates(provider.harnessId)) }),
        ...(canApplyUpdateFor(provider) ? [ui.button({ text: "Update", disabled, onPress: view.Handler(() => applyUpdate(provider, false)) })] : []),
        ...(canUpdateFromSourceFor(provider) ? [ui.button({ text: "From source", disabled, onPress: view.Handler(() => applyUpdate(provider, true)) })] : []),
      ]),
      ...(provider.updateState.message === undefined ? [] : [ui.text(provider.updateState.message)]),
    ]))
    return ui.col({ gap: 10 }, children)
  }
  const envRow = (view: View, provider: Provider): UiNode => {
    const disabled = state.busy || !rpcAvailable(ctx)
    return ui.col({ gap: 6 }, [
      ui.text(`Environment variables (${provider.env.length})`),
      ...provider.env.map((entry) => ui.row({ gap: 8 }, [
        ui.text(`${entry.key} · ${entry.scope.kind === "harness" ? "harness" : "shared-global"}${entry.isSecret ? " · secret" : ""}${entry.hasValue ? " · set" : ""}`),
        ui.button({ text: `Remove ${entry.key}`, disabled, onPress: view.Handler(() => mutate("providers.env.remove", { scope: currentScope(), envScope: entry.scope, key: entry.key })) }),
      ])),
      ui.row({ gap: 8 }, [
        ui.select({ label: "Variable scope", value: state.envScopeValue, disabled, options: [{ value: "harness", label: "Harness" }, { value: "shared-global", label: "Shared global" }], onChange: view.Handler((event) => { state.envScopeValue = event.value ?? "harness"; redraw.Fire() }) }),
        ui.field({ label: "Variable name", editor: envKeyEditor, placeholder: "VARIABLE_NAME", disabled }),
        ui.field({ label: "Variable value", editor: envValueEditor, placeholder: "Variable value", secure: state.envSecret, disabled }),
        ui.switch({ label: "Toggle secret storage", checked: state.envSecret, disabled, onChange: view.Handler((event) => { state.envSecret = event.checked === true; redraw.Fire() }) }),
        ui.button({ text: "Add variable", disabled, onPress: view.Handler(() => saveEnv(provider)) }),
      ]),
    ])
  }
  const buildPage = (view: View): UiNode => {
    const rpcOk = rpcAvailable(ctx), disabled = state.busy || !rpcOk, selected = selectedProvider()
    const overview: UiNode[] = [
      ui.row({ gap: 8 }, [
        ui.text("ACP Harnesses"), ui.badge({ text: state.hostLabel, variant: "subtle" }),
        ui.badge({ text: state.lastCheckedAt === null ? "not checked" : state.lastCheckedAt, variant: "neutral" }),
        ui.button({ text: "Refresh", disabled: disabled || state.loading, onPress: view.Handler(() => refresh()) }),
        ui.button({ text: "Check updates", disabled, onPress: view.Handler(() => checkUpdates()) }),
      ]),
    ]
    if (state.loading) overview.push(ui.text("Loading ACP harnesses..."))
    if (!rpcOk) overview.push(ui.text("ACP harness RPC is unavailable in this window. Provider management is disabled."))
    if (state.error !== undefined) overview.push(ui.text(`Error: ${state.error}`))
    const scopes = scopeOptions(ctx)
    if (scopes.length > 1) {
      overview.push(ui.select({ label: "Project scope", value: state.scopeValue, options: scopes, disabled: state.busy || !rpcOk, onChange: view.Handler((event) => {
        const next = event.value ?? GLOBAL_SCOPE
        if (next === state.scopeValue) return
        state.scopeValue = next; state.selectedHarnessId = undefined; state.providers = []; state.denies = []; resetInteraction(); return refresh()
      }) }))
    }
    if (state.providers.length > 0) {
      overview.push(ui.row({ gap: 8, wrap: true }, state.providers.map((provider) => ui.button({
        text: `${provider.displayName}${provider.enabled ? "" : " (disabled)"}`, pressed: provider.harnessId === selected?.harnessId, disabled: state.busy, onPress: view.Handler(() => selectProvider(provider.harnessId)),
      }))))
      const denies = selected === undefined ? state.denies : state.denies.filter((deny) => deny.harnessId === selected.harnessId)
      overview.push(ui.col({ gap: 6 }, [
        ui.row({ gap: 8 }, [
          ui.text(`Saved permission denies (${denies.length})`),
          ui.button({ text: "Clear all denies", disabled: disabled || denies.length === 0, onPress: view.Handler(() => clearAllDenies(selected)) }),
        ]),
        ...denies.map((deny) => ui.row({ gap: 8 }, [
          ui.text(`${deny.harnessId} · ${deny.action} · ${deny.resource}`),
          ui.button({ text: `Clear deny ${deny.id}`, disabled, onPress: view.Handler(() => mutate("providers.permissions.clearDeny", { id: deny.id })) }),
        ])),
      ]))
    } else if (!state.loading && rpcOk) overview.push(ui.text("No ACP harness providers were reported."))
    if (state.capabilities.canAddHarness) {
      overview.push(ui.col({ gap: 6 }, [
        ui.text("Add registry harness"),
        ui.field({ label: "Registry agent id or command", editor: addTargetEditor, placeholder: "agent id or command", disabled }),
        ui.field({ label: "Display name", editor: addDisplayEditor, placeholder: "Optional display name", disabled }),
        ui.button({ text: "Add harness", disabled, onPress: view.Handler(() => addProvider()) }),
      ]))
    }
    const children: UiNode[] = [
      ui.settingsRow({ id: SETTINGS_PAGE_ID, title: "ACP Harnesses", description: "Configure Devin, Antigravity, Claude ACP, Cursor, and GitHub Copilot ACP harnesses" }, focusedRow(state.focusedEntry === SETTINGS_PAGE_ID, ui.col({ gap: 6 }, overview))),
    ]
    if (selected !== undefined) {
      children.push(ui.settingsRow({ id: RUNTIME_ENTRY_ID, title: "ACP harness runtime & sign-in", description: "OpenCode /connect and Steward-local multi-account login, account switching, auto-detected binary path, bridge policy, and updates" }, focusedRow(state.focusedEntry === RUNTIME_ENTRY_ID, runtimeRow(view, selected))))
      children.push(ui.settingsRow({ id: ENV_ENTRY_ID, title: "ACP harness environment variables", description: "Per-harness and shared-global environment variables and write-only secrets" }, focusedRow(state.focusedEntry === ENV_ENTRY_ID, envRow(view, selected))))
    }
    return ui.col({ gap: 12 }, children)
  }
  ctx.AddSettingsPage({
    id: SETTINGS_PAGE_ID, title: "ACP Harnesses",
    description: "Configure Devin, Antigravity, Claude ACP, Cursor, and GitHub Copilot ACP harnesses", icon: "console",
    entries: [
      { id: SETTINGS_PAGE_ID, title: "ACP Harnesses", description: "Configure Devin, Antigravity, Claude ACP, Cursor, and GitHub Copilot ACP harnesses", keywords: "steward acp harness agent devin antigravity claude cursor copilot oauth" },
      { id: RUNTIME_ENTRY_ID, title: "ACP harness runtime & sign-in", description: "OpenCode /connect and Steward-local multi-account login, account switching, auto-detected binary path, bridge policy, and updates", keywords: "oauth sign-in logout switch account binary path bridge isolation from-source update connect" },
      { id: ENV_ENTRY_ID, title: "ACP harness environment variables", description: "Per-harness and shared-global environment variables and write-only secrets", keywords: "env environment api key secret variables" },
    ],
    render: (view, props) => view.Memo("steward-acp-harnesses-page", `${redraw.Version()}:${props.target ?? ""}`, () => {
      if (!initialLoadStarted) { initialLoadStarted = true; if (rpcAvailable(ctx)) Promise.resolve().then(() => refresh()) }
      applyTarget(props.target)
      return buildPage(view)
    }),
  })
  if (typeof ctx.AddCommand === "function") {
    ctx.AddCommand({
      id: COMMAND_ID, title: "ACP Harnesses", description: "Open dedicated ACP Harnesses settings",
      keywords: "steward acp harnesses agents devin antigravity claude cursor copilot",
      group: "ACP Harnesses", section: "model", slash: { name: "acp-harnesses" }, run: () => openSettings(ctx),
    })
  }
}
module.exports = plugin.defineWindow((ctx: WindowContext) => setupWindow(ctx))
