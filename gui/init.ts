const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const RPC_ID = "hmoc-steward.providers"
const SETTINGS_PAGE_ID = "steward-acp-harnesses", RUNTIME_ENTRY_ID = "steward-acp-harnesses-runtime", ENV_ENTRY_ID = "steward-acp-harnesses-env"
const ENTRY_IDS: readonly string[] = [SETTINGS_PAGE_ID, RUNTIME_ENTRY_ID, ENV_ENTRY_ID]
const COMMAND_ID = "acp-harnesses", GLOBAL_SCOPE = "__global__"
const OVERVIEW_DESC = "Configure Devin, Antigravity, Claude ACP, Cursor, and GitHub Copilot ACP harnesses"
const RUNTIME_DESC = "OpenCode /connect and Steward-local multi-account login, account switching, auto-detected binary path, bridge policy, and updates"
const ENV_DESC = "Per-harness and shared-global environment variables and write-only secrets"
const CONNECT_GUARD = "Managed via OpenCode /connect. Disconnect this account in OpenCode /connect or Settings AccountMenu."
const PRE260_GUIDANCE = "ACP Harnesses settings page requires OpenCode Desktop 2.6+. Use /acp-harnesses in TUI or /acp-doctor."
const FALLBACK_AUTH_OPTIONS: readonly SelectOption[] = [
  { value: "oauth-personal", label: "OAuth (personal)" }, { value: "oauth", label: "OAuth" }, { value: "api-key", label: "API key" },
  { value: "command", label: "CLI command" }, { value: "external", label: "External CLI session" },
]
type Scope = { readonly kind: "global" } | { readonly kind: "project"; readonly directory: string }
type EnvScope = { readonly kind: "harness"; readonly harnessId: string } | { readonly kind: "shared-global" }
type BridgeMode = boolean | "same-provider" | "same-provider-auto"
type ConfigSource = "declarative" | "project-kv" | "global-kv" | "default"
type BillingMode = "subscription-oauth" | "api-key" | "plan-token" | "cli-session" | "unknown"
type ConfigSources = { readonly enabled: ConfigSource; readonly binaryPath: ConfigSource; readonly bridgeMode: ConfigSource; readonly runtimeVariant: ConfigSource }
type Account = { readonly accountId: string; readonly label: string; readonly active: boolean; readonly recordedAt: string; readonly ownership: "opencode-connect" | "steward-local" }
type EnvEntry = { readonly key: string; readonly scope: EnvScope; readonly value: string | null; readonly isSecret: boolean; readonly hasValue: boolean; readonly updatedAt?: string }
type UpdateState = { readonly status: string; readonly availableVersion?: string; readonly lastCheckedAt?: string; readonly message?: string }
type Discovery = { readonly outcome: string; readonly attemptedAt: string; readonly observedAt?: string; readonly detail?: string }
type SelectOption = { readonly value: string; readonly label: string }
type Provider = {
  readonly harnessId: string; readonly providerId: string; readonly displayName: string; readonly version: string | null
  readonly enabled: boolean; readonly binaryPath: string | null; readonly declarativeBinaryPath?: string | null; readonly detectedBinaryPath: string | null
  readonly acpBinarySource?: string | null; readonly bridgeMode: BridgeMode; readonly configSources?: ConfigSources
  readonly authKind: string; readonly authStatus: string; readonly billingMode?: BillingMode; readonly signInGuidance?: string
  readonly authMethodOptions?: readonly SelectOption[]; readonly discovery?: Discovery
  readonly accounts: readonly Account[]; readonly env: readonly EnvEntry[]; readonly updateState: UpdateState
  readonly runtimeVariant?: "cli" | "language-server"; readonly canApplyUpdate?: boolean; readonly canUpdateFromSource?: boolean
}
type Deny = { readonly id: string; readonly harnessId: string; readonly projectRoot: string; readonly accountId: string; readonly action: string; readonly resource: string; readonly createdAt: string; readonly updatedAt: string }
type Capabilities = { readonly canAddHarness: boolean; readonly canApplyUpdate: boolean; readonly canUpdateFromSource: boolean }
type PendingAuth = { readonly attemptId: string; readonly harnessId: string; readonly mode: string; readonly url?: string; readonly instructions?: string; readonly copyCommand?: string }
interface GuiState {
  loading: boolean; busy: boolean; error: string | undefined; hostLabel: string; lastCheckedAt: string | null; providers: readonly Provider[]
  capabilities: Capabilities; denies: readonly Deny[]; selectedHarnessId: string | undefined; pendingAuth: PendingAuth | undefined
  lastTarget: string | undefined; focusedEntry: string | undefined; confirmSignOutKey: string | null
  scopeValue: string; authMethod: string | undefined; renameTargetId: string | undefined; envScopeValue: string; envSecret: boolean
}
const NO_CAPABILITIES: Capabilities = { canAddHarness: false, canApplyUpdate: false, canUpdateFromSource: false }
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const isStr = (v: unknown): v is string => typeof v === "string"
const optStr = (v: unknown): string | undefined => (isStr(v) ? v : undefined)
const nullOrStr = (v: unknown): string | null => (v === null || isStr(v) ? v : null)
const errorText = (c: unknown): string => (c instanceof Error ? c.message : String(c))
const isBridgeMode = (v: unknown): v is BridgeMode => v === true || v === false || v === "same-provider" || v === "same-provider-auto"
const parseEnvScope = (v: unknown): EnvScope | undefined => (!isRecord(v) ? undefined : v.kind === "shared-global" ? { kind: "shared-global" } : v.kind === "harness" && isStr(v.harnessId) && v.harnessId.trim() !== "" ? { kind: "harness", harnessId: v.harnessId } : undefined)
const parseAccount = (v: unknown): Account | undefined => {
  if (!isRecord(v) || !isStr(v.accountId) || !isStr(v.label) || !isStr(v.recordedAt) || typeof v.active !== "boolean") return undefined
  const ownership = v.ownership === "opencode-connect" ? "opencode-connect" : v.ownership === "steward-local" ? "steward-local" : undefined
  return ownership === undefined ? undefined : { accountId: v.accountId, label: v.label, active: v.active, recordedAt: v.recordedAt, ownership }
}
const parseEnvEntry = (v: unknown): EnvEntry | undefined => {
  if (!isRecord(v) || !isStr(v.key) || typeof v.isSecret !== "boolean" || typeof v.hasValue !== "boolean") return undefined
  const scope = parseEnvScope(v.scope), updatedAt = optStr(v.updatedAt); return scope === undefined ? undefined : { key: v.key, scope, value: nullOrStr(v.value), isSecret: v.isSecret, hasValue: v.hasValue, ...(updatedAt === undefined ? {} : { updatedAt }) }
}
const parseUpdateState = (v: unknown): UpdateState => {
  if (!isRecord(v) || !isStr(v.status)) return { status: "idle" }
  const availableVersion = optStr(v.availableVersion), lastCheckedAt = optStr(v.lastCheckedAt), message = optStr(v.message)
  return { status: v.status, ...(availableVersion === undefined ? {} : { availableVersion }), ...(lastCheckedAt === undefined ? {} : { lastCheckedAt }), ...(message === undefined ? {} : { message }) }
}
const parseConfigSource = (v: unknown): ConfigSource | undefined => (v === "declarative" || v === "project-kv" || v === "global-kv" || v === "default" ? v : undefined)
const parseConfigSources = (v: unknown): ConfigSources | undefined => {
  if (!isRecord(v)) return undefined
  const enabled = parseConfigSource(v.enabled), binaryPath = parseConfigSource(v.binaryPath), bridgeMode = parseConfigSource(v.bridgeMode), runtimeVariant = parseConfigSource(v.runtimeVariant)
  return enabled && binaryPath && bridgeMode && runtimeVariant ? { enabled, binaryPath, bridgeMode, runtimeVariant } : undefined
}
const parseBillingMode = (v: unknown): BillingMode | undefined => (v === "subscription-oauth" || v === "api-key" || v === "plan-token" || v === "cli-session" || v === "unknown" ? v : undefined)
const parseDiscovery = (v: unknown): Discovery | undefined => {
  if (!isRecord(v) || !isStr(v.outcome) || !isStr(v.attemptedAt)) return undefined
  const observedAt = optStr(v.observedAt), detail = optStr(v.detail)
  return { outcome: v.outcome, attemptedAt: v.attemptedAt, ...(observedAt === undefined ? {} : { observedAt }), ...(detail === undefined ? {} : { detail }) }
}
const parseAuthOption = (v: unknown): SelectOption | undefined => (isRecord(v) && isStr(v.value) && v.value.trim() !== "" && isStr(v.label) && v.label.trim() !== "" ? { value: v.value, label: v.label } : undefined)
const parseProvider = (v: unknown): Provider | undefined => {
  if (!isRecord(v) || !isStr(v.harnessId) || !isStr(v.providerId) || !isStr(v.displayName)) return undefined
  const accounts = Array.isArray(v.accounts) ? v.accounts.map(parseAccount).filter((e): e is Account => e !== undefined) : []
  const env = Array.isArray(v.env) ? v.env.map(parseEnvEntry).filter((e): e is EnvEntry => e !== undefined) : []
  const runtimeVariant = v.runtimeVariant === "cli" || v.runtimeVariant === "language-server" ? v.runtimeVariant : undefined
  const declarativeBinaryPath = v.declarativeBinaryPath === undefined ? undefined : nullOrStr(v.declarativeBinaryPath)
  const acpBinarySource = v.acpBinarySource === undefined ? undefined : nullOrStr(v.acpBinarySource)
  const billingMode = parseBillingMode(v.billingMode), signInGuidance = optStr(v.signInGuidance), discovery = parseDiscovery(v.discovery)
  const authMethodOptions = Array.isArray(v.authMethodOptions) ? v.authMethodOptions.map(parseAuthOption).filter((e): e is SelectOption => e !== undefined) : undefined
  const configSources = parseConfigSources(v.configSources)
  return {
    harnessId: v.harnessId, providerId: v.providerId, displayName: v.displayName, version: nullOrStr(v.version),
    enabled: typeof v.enabled === "boolean" ? v.enabled : true, binaryPath: nullOrStr(v.binaryPath), detectedBinaryPath: nullOrStr(v.detectedBinaryPath),
    bridgeMode: isBridgeMode(v.bridgeMode) ? v.bridgeMode : true, authKind: isStr(v.authKind) ? v.authKind : "external",
    authStatus: isStr(v.authStatus) ? v.authStatus : "unknown", accounts, env, updateState: parseUpdateState(v.updateState),
    ...(declarativeBinaryPath === undefined ? {} : { declarativeBinaryPath }), ...(acpBinarySource === undefined ? {} : { acpBinarySource }),
    ...(billingMode === undefined ? {} : { billingMode }), ...(signInGuidance === undefined ? {} : { signInGuidance }),
    ...(authMethodOptions === undefined || authMethodOptions.length === 0 ? {} : { authMethodOptions }),
    ...(discovery === undefined ? {} : { discovery }), ...(configSources === undefined ? {} : { configSources }),
    ...(runtimeVariant === undefined ? {} : { runtimeVariant }),
    ...(typeof v.canApplyUpdate === "boolean" ? { canApplyUpdate: v.canApplyUpdate } : {}),
    ...(typeof v.canUpdateFromSource === "boolean" ? { canUpdateFromSource: v.canUpdateFromSource } : {}),
  }
}
const parseDeny = (v: unknown): Deny | undefined => {
  if (!isRecord(v)) return undefined
  const { id, harnessId, projectRoot, accountId, action, resource, createdAt, updatedAt } = v
  return isStr(id) && isStr(harnessId) && isStr(projectRoot) && isStr(accountId) && isStr(action) && isStr(resource) && isStr(createdAt) && isStr(updatedAt) ? { id, harnessId, projectRoot, accountId, action, resource, createdAt, updatedAt } : undefined
}
const parseCapabilities = (v: unknown): Capabilities => (!isRecord(v) ? NO_CAPABILITIES : { canAddHarness: v.canAddHarness === true, canApplyUpdate: v.canApplyUpdate === true, canUpdateFromSource: v.canUpdateFromSource === true })
const rpcAvailable = (ctx: WindowContext): boolean => { try { const s = ctx.GetService("Server"); return s !== undefined && typeof s.RpcAsync === "function" } catch { return false } }
const callRpc = async <T>(ctx: WindowContext, method: string, input: unknown): Promise<T> => {
  const s = ctx.GetService("Server"), res = input === undefined ? await s.RpcAsync<T, undefined>(RPC_ID, method) : await s.RpcAsync<T, unknown>(RPC_ID, method, input)
  if (!res.ok) throw new Error(res.error ?? (res.text.trim() === "" ? `RPC ${method} failed (${res.status})` : res.text))
  if (res.json === undefined) throw new Error(`RPC ${method} returned no JSON payload`)
  return res.json
}
const notifyError = (ctx: WindowContext, msg: string): void => { try { ctx.GetService("Toast").Error("ACP Harnesses", msg) } catch {} }
const notifyInfo = (ctx: WindowContext, msg: string): void => {
  try { const t = ctx.GetService("Toast"); if (t !== undefined && typeof t.Info === "function") t.Info("ACP Harnesses", msg); else if (t !== undefined && typeof t.Error === "function") t.Error("ACP Harnesses", msg) } catch {}
}
const openSettings = (ctx: WindowContext, hasSettingsPage: boolean): void => {
  if (!hasSettingsPage) { notifyInfo(ctx, PRE260_GUIDANCE); return }
  try { const l = ctx.GetService("Layout"); if (l !== undefined && typeof l.OpenSettings === "function") { l.OpenSettings(SETTINGS_PAGE_ID); return } } catch {}
  notifyInfo(ctx, PRE260_GUIDANCE)
}
const scopeOptions = (ctx: WindowContext): SelectOption[] => {
  const options: SelectOption[] = [{ value: GLOBAL_SCOPE, label: "All projects" }], seen = new Set<string>()
  const add = (dir: string | undefined): void => { if (dir !== undefined && dir !== "" && !seen.has(dir)) { seen.add(dir); options.push({ value: dir, label: dir }) } }
  try { const sessions = ctx.GetService("Sessions"), routed = sessions.Routed(); if (routed !== null) add(routed.directory); for (const s of sessions.List()) add(s.directory) } catch {}
  return options
}
const bridgeToSelect = (m: BridgeMode): string => (m === true ? "cross-provider" : m === false ? "disabled" : m === "same-provider-auto" ? "same-provider-auto" : "same-provider")
const selectToBridge = (v: string): BridgeMode | undefined => (v === "cross-provider" ? true : v === "disabled" ? false : v === "same-provider" || v === "same-provider-auto" ? v : undefined)
const billingLabel = (m: BillingMode): string => (m === "subscription-oauth" ? "Subscription OAuth" : m === "api-key" ? "API key (pay-per-token)" : m === "plan-token" ? "Plan token" : m === "cli-session" ? "CLI session" : "Unknown")
const defaultAuthMethod = (p: Provider): string => (p.authKind === "api-key" ? "api-key" : p.authKind === "command" ? "command" : p.authKind === "oauth-personal" ? "oauth-personal" : p.authKind === "oauth-browser" ? "oauth" : "external")
const statusVariant = (s: string): "success" | "danger" | "warning" => (s === "signed-in" || s === "external" ? "success" : s === "signed-out" ? "danger" : "warning")
const focusedRow = (focused: boolean, control: UiNode): UiNode => (focused ? ui.col({ gap: 6 }, [ui.badge({ text: "Focused section", variant: "subtle" }), control]) : control)
const signOutAccount = (p: Provider, t: Account | undefined): Account | undefined => t ?? p.accounts.find((e) => e.active) ?? p.accounts[0]
const signOutKey = (p: Provider, t: Account | undefined): string => `${p.harnessId}:${signOutAccount(p, t)?.accountId ?? ""}`
const setupWindow = (ctx: WindowContext): void => {
  if (!ctx) return
  const hasSettingsPage = typeof ctx.AddSettingsPage === "function"
  if (typeof ctx.AddCommand === "function") {
    ctx.AddCommand({
      id: COMMAND_ID, title: "ACP Harnesses", description: "Open dedicated ACP Harnesses settings",
      keywords: "steward acp harnesses agents devin antigravity claude cursor copilot",
      group: "ACP Harnesses", section: "model", slash: { name: "acp-harnesses" }, run: () => openSettings(ctx, hasSettingsPage),
    })
  }
  if (!hasSettingsPage) return
  const redraw = ctx.CreateSignal<[]>()
  const state: GuiState = {
    loading: false, busy: false, error: undefined, hostLabel: "local", lastCheckedAt: null, providers: [], capabilities: NO_CAPABILITIES, denies: [],
    selectedHarnessId: undefined, pendingAuth: undefined, lastTarget: undefined, focusedEntry: undefined, confirmSignOutKey: null,
    scopeValue: GLOBAL_SCOPE, authMethod: undefined, renameTargetId: undefined, envScopeValue: "harness", envSecret: false,
  }
  const binaryEditor = ctx.CreateEditor(), envKeyEditor = ctx.CreateEditor(), envValueEditor = ctx.CreateEditor()
  const authCodeEditor = ctx.CreateEditor(), apiKeyEditor = ctx.CreateEditor(), accountLabelEditor = ctx.CreateEditor()
  const renameEditor = ctx.CreateEditor(), addTargetEditor = ctx.CreateEditor(), addDisplayEditor = ctx.CreateEditor()
  let syncedBinaryKey: string | undefined, initialLoadStarted = false, refreshSeq = 0
  const currentScope = (): Scope => (state.scopeValue === GLOBAL_SCOPE ? { kind: "global" } : { kind: "project", directory: state.scopeValue })
  const selectedProvider = (): Provider | undefined => state.providers.find((p) => p.harnessId === state.selectedHarnessId) ?? state.providers[0]
  const resetInteraction = (): void => { envKeyEditor.SetText(""); envValueEditor.SetText(""); state.envSecret = false; state.envScopeValue = "harness"; state.confirmSignOutKey = null }
  const syncBinaryEditor = (p: Provider | undefined): void => {
    if (p === undefined) return
    const key = `${p.harnessId}\u0000${p.binaryPath ?? ""}`
    if (key !== syncedBinaryKey) { syncedBinaryKey = key; binaryEditor.SetText(p.binaryPath ?? "") }
  }
  const applySelection = (harnessId: string): void => {
    const changed = state.selectedHarnessId !== harnessId
    state.selectedHarnessId = harnessId; state.authMethod = undefined; state.renameTargetId = undefined
    if (changed) resetInteraction()
    syncBinaryEditor(state.providers.find((e) => e.harnessId === harnessId))
  }
  const selectProvider = (harnessId: string): void => { applySelection(harnessId); redraw.Fire() }
  const refresh = async (): Promise<void> => {
    const seq = (refreshSeq += 1)
    if (!rpcAvailable(ctx)) { state.loading = false; state.error = "ACP harness RPC is unavailable in this window."; redraw.Fire(); return }
    state.loading = true; redraw.Fire()
    try {
      const scope = currentScope(), listed = await callRpc<unknown>(ctx, "providers.list", { scope })
      if (seq !== refreshSeq) return
      const providers = (isRecord(listed) && Array.isArray(listed.providers) ? listed.providers : []).map(parseProvider).filter((e): e is Provider => e !== undefined)
      let denies: readonly Deny[] = []
      try {
        const listedDenies = await callRpc<unknown>(ctx, "providers.permissions.listDenies", { scope, ...(scope.kind === "project" ? { projectRoot: scope.directory } : {}) })
        if (seq !== refreshSeq) return
        denies = isRecord(listedDenies) && Array.isArray(listedDenies.denies) ? listedDenies.denies.map(parseDeny).filter((e): e is Deny => e !== undefined) : []
      } catch { denies = [] }
      if (seq !== refreshSeq) return
      state.providers = providers; state.denies = denies; state.error = undefined
      state.hostLabel = isRecord(listed) && isStr(listed.hostLabel) ? listed.hostLabel : "local"
      state.lastCheckedAt = isRecord(listed) && isStr(listed.lastCheckedAt) ? listed.lastCheckedAt : null
      state.capabilities = parseCapabilities(isRecord(listed) ? listed.capabilities : undefined)
      if (state.selectedHarnessId === undefined || !providers.some((e) => e.harnessId === state.selectedHarnessId)) {
        state.selectedHarnessId = providers[0]?.harnessId; state.authMethod = undefined; state.renameTargetId = undefined; resetInteraction()
      }
      syncBinaryEditor(selectedProvider())
    } catch (cause) { if (seq === refreshSeq) state.error = errorText(cause) } finally { if (seq === refreshSeq) { state.loading = false; redraw.Fire() } }
  }
  const fail = (msg: string): void => { state.error = msg; notifyError(ctx, msg); redraw.Fire() }
  const runAction = async (work: () => Promise<void>): Promise<void> => {
    if (state.busy) return
    state.busy = true; state.error = undefined; redraw.Fire()
    try { await work() } catch (cause) { state.error = errorText(cause); notifyError(ctx, state.error) } finally { state.busy = false; redraw.Fire() }
  }
  const mutate = (method: string, input: unknown): Promise<void> => runAction(async () => { await callRpc<unknown>(ctx, method, input); await refresh() })
  const canApplyUpdateFor = (p: Provider): boolean => state.capabilities.canApplyUpdate && (p.canApplyUpdate ?? true)
  const canUpdateFromSourceFor = (p: Provider): boolean => state.capabilities.canUpdateFromSource && p.authKind !== "external" && p.canUpdateFromSource === true
  const setBridgeMode = (p: Provider, v: string): Promise<void> => { const b = selectToBridge(v); return b === undefined ? Promise.resolve(fail("Invalid bridge mode selection.")) : mutate("providers.setBridgeMode", { scope: currentScope(), harnessId: p.harnessId, bridge: b }) }
  const setRuntimeVariant = (p: Provider, v: string): Promise<void> => (v === "cli" || v === "language-server" ? mutate("providers.setRuntimeVariant", { scope: currentScope(), harnessId: p.harnessId, runtimeVariant: v }) : Promise.resolve(fail("Invalid runtime variant selection.")))
  const checkUpdates = (harnessId?: string): Promise<void> => runAction(async () => {
    const result = await callRpc<unknown>(ctx, "providers.checkUpdates", harnessId === undefined ? {} : { harnessId })
    if (isRecord(result) && isStr(result.checkedAt)) state.lastCheckedAt = result.checkedAt
    if (isRecord(result) && isRecord(result.updates)) {
      const updates = result.updates
      state.providers = state.providers.map((p) => { const next = updates[p.harnessId]; return next === undefined ? p : { ...p, updateState: parseUpdateState(next) } })
    }
    redraw.Fire()
  })
  const applyUpdate = (p: Provider, fromSource: boolean): Promise<void> => {
    if (!canApplyUpdateFor(p)) return Promise.resolve(fail(`No verified update artifact is configured for "${p.harnessId}".`))
    if (fromSource && !canUpdateFromSourceFor(p)) return Promise.resolve(fail(`From-source updates are not available for "${p.harnessId}".`))
    return mutate("providers.update", { harnessId: p.harnessId, ...(fromSource ? { fromSource: true } : {}) })
  }
  const startAuth = (p: Provider, method: string): Promise<void> => {
    const label = accountLabelEditor.Text().trim()
    if (method === "api-key") {
      const apiKey = apiKeyEditor.Text().trim()
      if (apiKey === "") return Promise.resolve(fail("API key is required."))
      return runAction(async () => { await callRpc<unknown>(ctx, "providers.auth.start", { harnessId: p.harnessId, methodId: "api-key", apiKey, isolatedProfile: true, ...(label === "" ? {} : { label }) }); apiKeyEditor.SetText(""); accountLabelEditor.SetText(""); await refresh() })
    }
    return runAction(async () => {
      const result = await callRpc<unknown>(ctx, "providers.auth.start", { harnessId: p.harnessId, ...(method === "oauth" ? {} : { methodId: method }), isolatedProfile: true, ...(label === "" ? {} : { label }) })
      accountLabelEditor.SetText("")
      const status = isRecord(result) && isStr(result.status) ? result.status : "", attemptId = isRecord(result) && isStr(result.attemptId) ? result.attemptId : ""
      if (status === "signed-in") { state.pendingAuth = undefined; await refresh(); return }
      if (attemptId === "") throw new Error("Sign-in did not return an attempt id.")
      const url = isRecord(result) ? optStr(result.url) : undefined, instructions = isRecord(result) ? optStr(result.instructions) : undefined
      const copyCommand = isRecord(result) ? optStr(result.copyCommand) : undefined, mode = isRecord(result) && isStr(result.mode) ? result.mode : "auto"
      state.pendingAuth = { attemptId, harnessId: p.harnessId, mode, ...(url === undefined ? {} : { url }), ...(instructions === undefined ? {} : { instructions }), ...(copyCommand === undefined ? {} : { copyCommand }) }
    })
  }
  const completeAuth = (p: Provider, pending: PendingAuth): Promise<void> => {
    const code = authCodeEditor.Text().trim()
    if (pending.mode === "code" && code === "") return Promise.resolve(fail("Authorization code is required."))
    return runAction(async () => { await callRpc<unknown>(ctx, "providers.auth.complete", { harnessId: p.harnessId, attemptId: pending.attemptId, ...(pending.mode === "code" ? { codeOrRedirect: code } : {}) }); authCodeEditor.SetText(""); state.pendingAuth = undefined; await refresh() })
  }
  const cancelAuth = (p: Provider, pending: PendingAuth): Promise<void> => runAction(async () => {
    await callRpc<unknown>(ctx, "providers.auth.cancel", { harnessId: p.harnessId, attemptId: pending.attemptId }); authCodeEditor.SetText(""); state.pendingAuth = undefined
  })
  const beginSignOut = (p: Provider, t: Account | undefined): Promise<void> => {
    if (signOutAccount(p, t)?.ownership === "opencode-connect") return Promise.resolve(fail(CONNECT_GUARD))
    state.confirmSignOutKey = signOutKey(p, t); redraw.Fire(); return Promise.resolve()
  }
  const cancelSignOut = (): void => { state.confirmSignOutKey = null; redraw.Fire() }
  const logout = (p: Provider, t: Account | undefined): Promise<void> => {
    const acc = signOutAccount(p, t)
    if (acc?.ownership === "opencode-connect") return Promise.resolve(fail(CONNECT_GUARD))
    state.confirmSignOutKey = null; return mutate("providers.auth.logout", { harnessId: p.harnessId, ...(acc === undefined ? {} : { accountId: acc.accountId }) })
  }
  const renameAccount = (p: Provider, accountId: string): Promise<void> => {
    const label = renameEditor.Text().trim()
    if (label === "") return Promise.resolve(fail("Account label is required."))
    return runAction(async () => { await callRpc<unknown>(ctx, "providers.auth.renameAccount", { harnessId: p.harnessId, accountId, label }); renameEditor.SetText(""); state.renameTargetId = undefined; await refresh() })
  }
  const saveEnv = (p: Provider): Promise<void> => {
    const key = envKeyEditor.Text().trim()
    if (key === "") return Promise.resolve(fail("Variable name is required."))
    const envScope: EnvScope = state.envScopeValue === "shared-global" ? { kind: "shared-global" } : { kind: "harness", harnessId: p.harnessId }
    return runAction(async () => { await callRpc<unknown>(ctx, "providers.env.set", { scope: currentScope(), envScope, key, value: envValueEditor.Text(), isSecret: state.envSecret }); envKeyEditor.SetText(""); envValueEditor.SetText(""); state.envSecret = false; await refresh() })
  }
  const saveBinaryPath = (p: Provider, clear: boolean): Promise<void> => {
    const trimmed = clear ? "" : binaryEditor.Text().trim()
    return runAction(async () => { await callRpc<unknown>(ctx, "providers.setBinaryPath", { scope: currentScope(), harnessId: p.harnessId, binaryPath: trimmed === "" ? null : trimmed }); syncedBinaryKey = undefined; await refresh() })
  }
  const addProvider = (): Promise<void> => {
    if (!state.capabilities.canAddHarness) return Promise.resolve(fail("Adding harnesses is not available in this host."))
    const target = addTargetEditor.Text().trim(), displayName = addDisplayEditor.Text().trim()
    if (target === "") return Promise.resolve(fail("Registry agent id or command is required."))
    return runAction(async () => { await callRpc<unknown>(ctx, "providers.add", { scope: currentScope(), source: "registry", agentIdOrCommand: target, ...(displayName === "" ? {} : { displayName }) }); addTargetEditor.SetText(""); addDisplayEditor.SetText(""); await refresh() })
  }
  const clearAllDenies = (p: Provider | undefined): Promise<void> =>
    mutate("providers.permissions.clearAllDenies", { scope: currentScope(), ...(currentScope().kind === "project" ? { projectRoot: state.scopeValue } : {}), ...(p === undefined ? {} : { harnessId: p.harnessId }) })
  const applyTarget = (target: string | undefined): void => {
    const trimmed = target?.trim() ?? ""
    if (trimmed === "") { state.lastTarget = undefined; state.focusedEntry = undefined; return }
    if (trimmed === state.lastTarget) return
    if (ENTRY_IDS.includes(trimmed)) { state.lastTarget = trimmed; state.focusedEntry = trimmed; return }
    const match = state.providers.find((p) => p.harnessId === trimmed || p.providerId === trimmed)
    if (match !== undefined) { state.lastTarget = trimmed; state.focusedEntry = undefined; applySelection(match.harnessId) }
  }
  const runtimeRow = (view: View, p: Provider): UiNode => {
    const disabled = state.busy || !rpcAvailable(ctx), activeAccount = p.accounts.find((a) => a.active) ?? p.accounts[0]
    const pendingAuth = state.pendingAuth, pending = pendingAuth !== undefined && pendingAuth.harnessId === p.harnessId ? pendingAuth : undefined
    const authOptions = p.authMethodOptions !== undefined && p.authMethodOptions.length > 0 ? p.authMethodOptions : FALLBACK_AUTH_OPTIONS
    const preferredMethod = defaultAuthMethod(p), fallbackMethod = authOptions.some((o) => o.value === preferredMethod) ? preferredMethod : (authOptions[0]?.value ?? preferredMethod)
    const method = state.authMethod !== undefined && authOptions.some((o) => o.value === state.authMethod) ? state.authMethod : fallbackMethod
    const declarativeBin = (p.configSources === undefined || p.configSources.binaryPath === "declarative") && p.declarativeBinaryPath ? p.declarativeBinaryPath : null
    const binSourceSuffix = p.acpBinarySource ? ` (source: ${p.acpBinarySource})` : ""
    const children: UiNode[] = [
      ui.row({ gap: 8 }, [
        ui.text(p.displayName), ui.badge({ text: p.version !== null ? `v${p.version}` : p.binaryPath !== null || declarativeBin !== null || p.detectedBinaryPath !== null ? "custom" : "not installed", variant: "neutral" }),
        ui.badge({ text: p.authStatus === "signed-in" || p.authStatus === "external" ? "authenticated" : p.authStatus === "signed-out" ? "not authenticated" : "status unknown", variant: statusVariant(p.authStatus) }),
        ...(p.billingMode === undefined ? [] : [ui.badge({ text: `billing: ${billingLabel(p.billingMode)}`, variant: "subtle" })]),
        ui.badge({ text: p.providerId, variant: "subtle" }),
      ]),
      ui.text(p.binaryPath === null && declarativeBin !== null ? `Binary: opencode.json (${declarativeBin})${binSourceSuffix}` : p.detectedBinaryPath !== null ? `Detected binary: ${p.detectedBinaryPath}${binSourceSuffix}` : `No binary detected on PATH.${binSourceSuffix}`),
      ...(p.discovery === undefined ? [] : [ui.text(`Discovery: ${p.discovery.outcome}${p.discovery.detail ? ` — ${p.discovery.detail}` : ""}`)]),
      ui.row({ gap: 8 }, [ui.text("Enabled"), ui.switch({ label: "Enable harness", checked: p.enabled, disabled, onChange: view.Handler((e) => runAction(async () => { await callRpc<unknown>(ctx, "providers.setEnabled", { scope: currentScope(), harnessId: p.harnessId, enabled: e.checked === true }); await refresh() })) })]),
      ui.row({ gap: 8 }, [ui.text("Bridge mode"), ui.select({ label: "Bridge mode", value: bridgeToSelect(p.bridgeMode), disabled, options: [
        { value: "cross-provider", label: "Cross-provider" }, { value: "same-provider", label: "Same-provider" },
        { value: "same-provider-auto", label: "Same-provider (auto)" }, { value: "disabled", label: "Disabled" },
      ], onChange: view.Handler((e) => setBridgeMode(p, e.value ?? "")) })]),
      ...(p.runtimeVariant === undefined ? [] : [ui.row({ gap: 8 }, [ui.text("Runtime variant"), ui.select({ label: "Runtime variant", value: p.runtimeVariant, disabled, options: [{ value: "cli", label: "CLI" }, { value: "language-server", label: "Language server" }], onChange: view.Handler((e) => setRuntimeVariant(p, e.value ?? "")) })])]),
      ui.col({ gap: 6 }, [
        ui.text("Binary path"), ui.field({ label: "Binary path", editor: binaryEditor, placeholder: "/path/to/harness-binary", disabled }),
        ui.row({ gap: 8 }, [ui.button({ text: "Save binary path", disabled, onPress: view.Handler(() => saveBinaryPath(p, false)) }), ui.button({ text: "Clear binary path", disabled, onPress: view.Handler(() => saveBinaryPath(p, true)) })]),
      ]),
    ]
    if (p.accounts.length > 0) {
      const accountRows: UiNode[] = []
      for (const account of p.accounts) {
        accountRows.push(ui.row({ gap: 8 }, [
          ui.text(`${account.active ? "●" : "○"} ${account.label}`), ui.badge({ text: account.ownership === "opencode-connect" ? "OpenCode /connect" : "Steward local", variant: "subtle" }),
          ...(account.ownership === "steward-local" ? [
            ui.button({ text: state.renameTargetId === account.accountId ? "Cancel rename" : `Rename ${account.label}`, disabled, onPress: view.Handler(() => { state.renameTargetId = state.renameTargetId === account.accountId ? undefined : account.accountId; renameEditor.SetText(account.label); redraw.Fire() }) }),
            ...(state.confirmSignOutKey === signOutKey(p, account)
              ? [ui.button({ text: "Confirm sign out", disabled, onPress: view.Handler(() => logout(p, account)) }), ui.button({ text: "Cancel", disabled, onPress: view.Handler(() => cancelSignOut()) })]
              : [ui.button({ text: `Sign out ${account.label}`, disabled, onPress: view.Handler(() => beginSignOut(p, account)) })]),
          ] : []),
        ]))
        if (state.renameTargetId === account.accountId) accountRows.push(ui.col({ gap: 6 }, [
          ui.field({ label: "Account label", editor: renameEditor, placeholder: "Account label", disabled }), ui.button({ text: "Save name", disabled, onPress: view.Handler(() => renameAccount(p, account.accountId)) }),
        ]))
      }
      children.push(ui.col({ gap: 6 }, [
        ui.text(`Accounts (${p.accounts.length})`),
        ui.select({ label: "Active account", value: activeAccount?.accountId ?? "", disabled, options: p.accounts.map((a) => ({ value: a.accountId, label: `${a.label} (${a.ownership === "opencode-connect" ? "OpenCode /connect" : "Steward local"})` })), onChange: view.Handler((e) => {
          const accountId = e.value ?? ""; return accountId === "" || accountId === activeAccount?.accountId ? Promise.resolve() : mutate("providers.auth.switchAccount", { harnessId: p.harnessId, accountId })
        }) }),
        ...accountRows,
        ...(activeAccount?.ownership === "opencode-connect" ? [ui.text(CONNECT_GUARD)] : state.confirmSignOutKey === signOutKey(p, undefined)
          ? [ui.button({ text: "Confirm sign out", disabled, onPress: view.Handler(() => logout(p, undefined)) }), ui.button({ text: "Cancel", disabled, onPress: view.Handler(() => cancelSignOut()) })]
          : [ui.button({ text: "Sign out", disabled, onPress: view.Handler(() => beginSignOut(p, undefined)) })]),
      ]))
    }
    children.push(ui.col({ gap: 6 }, [
      ui.text("Sign-in"),
      ...(p.signInGuidance === undefined || p.signInGuidance.trim() === "" ? [] : [ui.text(p.signInGuidance)]),
      ui.select({ label: "Sign-in method", value: method, disabled, options: [...authOptions], onChange: view.Handler((e) => { state.authMethod = e.value ?? fallbackMethod; redraw.Fire() }) }),
      ui.field({ label: "New account label", editor: accountLabelEditor, placeholder: "Optional account label", disabled }),
      ...(method === "api-key" ? [ui.field({ label: "API key", editor: apiKeyEditor, placeholder: "API key", secure: true, disabled }), ui.button({ text: "Sign in with API key", disabled, onPress: view.Handler(() => startAuth(p, "api-key")) })] : [ui.button({ text: p.authStatus === "signed-in" ? "Add / Reconnect" : "Connect", disabled, onPress: view.Handler(() => startAuth(p, method)) })]),
      ...(pending === undefined ? [] : [
        ui.text(pending.instructions ?? pending.copyCommand ?? pending.url ?? `Pending sign-in (${pending.mode})`),
        ...(pending.url === undefined ? [] : [ui.text(pending.url)]),
        ...(pending.mode === "code" ? [ui.field({ label: "Authorization code", editor: authCodeEditor, placeholder: "Authorization code", disabled })] : []),
        ui.row({ gap: 8 }, [ui.button({ text: "Complete sign-in", disabled, onPress: view.Handler(() => completeAuth(p, pending)) }), ui.button({ text: "Cancel sign-in", disabled, onPress: view.Handler(() => cancelAuth(p, pending)) })]),
      ]),
    ]))
    children.push(ui.col({ gap: 6 }, [
      ui.row({ gap: 8 }, [
        ui.text(`Updates: ${p.updateState.status}${p.updateState.availableVersion === undefined ? "" : ` (${p.updateState.availableVersion})`}`),
        ui.button({ text: "Check updates", disabled, onPress: view.Handler(() => checkUpdates(p.harnessId)) }),
        ...(canApplyUpdateFor(p) ? [ui.button({ text: "Update", disabled, onPress: view.Handler(() => applyUpdate(p, false)) })] : []),
        ...(canUpdateFromSourceFor(p) ? [ui.button({ text: "From source", disabled, onPress: view.Handler(() => applyUpdate(p, true)) })] : []),
      ]),
      ...(p.updateState.message === undefined ? [] : [ui.text(p.updateState.message)]),
    ]))
    return ui.col({ gap: 10 }, children)
  }
  const envRow = (view: View, p: Provider): UiNode => {
    const disabled = state.busy || !rpcAvailable(ctx)
    return ui.col({ gap: 6 }, [
      ui.text(`Environment variables (${p.env.length})`),
      ...p.env.map((e) => ui.row({ gap: 8 }, [
        ui.text(`${e.key} · ${e.scope.kind === "harness" ? "harness" : "shared-global"}${e.isSecret ? " · secret" : ""}${e.hasValue ? " · set" : ""}`),
        ui.button({ text: `Remove ${e.key}`, disabled, onPress: view.Handler(() => mutate("providers.env.remove", { scope: currentScope(), envScope: e.scope, key: e.key })) }),
      ])),
      ui.row({ gap: 8 }, [
        ui.select({ label: "Variable scope", value: state.envScopeValue, disabled, options: [{ value: "harness", label: "Harness" }, { value: "shared-global", label: "Shared global" }], onChange: view.Handler((e) => { state.envScopeValue = e.value ?? "harness"; redraw.Fire() }) }),
        ui.field({ label: "Variable name", editor: envKeyEditor, placeholder: "VARIABLE_NAME", disabled }),
        ui.field({ label: "Variable value", editor: envValueEditor, placeholder: "Variable value", secure: state.envSecret, disabled }),
        ui.switch({ label: "Toggle secret storage", checked: state.envSecret, disabled, onChange: view.Handler((e) => { state.envSecret = e.checked === true; redraw.Fire() }) }),
        ui.button({ text: "Add variable", disabled, onPress: view.Handler(() => saveEnv(p)) }),
      ]),
    ])
  }
  const buildPage = (view: View): UiNode => {
    const rpcOk = rpcAvailable(ctx), disabled = state.busy || !rpcOk, selected = selectedProvider()
    const overview: UiNode[] = [ui.row({ gap: 8 }, [
      ui.text("ACP Harnesses"), ui.badge({ text: state.hostLabel, variant: "subtle" }), ui.badge({ text: state.lastCheckedAt === null ? "not checked" : state.lastCheckedAt, variant: "neutral" }),
      ui.button({ text: "Refresh", disabled: disabled || state.loading, onPress: view.Handler(() => refresh()) }), ui.button({ text: "Check updates", disabled, onPress: view.Handler(() => checkUpdates()) }),
    ])]
    if (state.loading) overview.push(ui.text("Loading ACP harnesses..."))
    if (!rpcOk) overview.push(ui.text("ACP harness RPC is unavailable in this window. Provider management is disabled."))
    if (state.error !== undefined) overview.push(ui.text(`Error: ${state.error}`))
    const scopes = scopeOptions(ctx)
    if (scopes.length > 1) {
      overview.push(ui.select({ label: "Project scope", value: state.scopeValue, options: scopes, disabled: state.busy || !rpcOk, onChange: view.Handler((e) => {
        const next = e.value ?? GLOBAL_SCOPE; if (next === state.scopeValue) return
        state.scopeValue = next; state.selectedHarnessId = undefined; state.providers = []; state.denies = []; resetInteraction(); return refresh()
      }) }))
    }
    if (state.providers.length > 0) {
      overview.push(ui.row({ gap: 8, wrap: true }, state.providers.map((p) => ui.button({ text: `${p.displayName}${p.enabled ? "" : " (disabled)"}`, pressed: p.harnessId === selected?.harnessId, disabled: state.busy, onPress: view.Handler(() => selectProvider(p.harnessId)) }))))
      const denies = selected === undefined ? state.denies : state.denies.filter((d) => d.harnessId === selected.harnessId)
      overview.push(ui.col({ gap: 6 }, [
        ui.row({ gap: 8 }, [ui.text(`Saved permission denies (${denies.length})`), ui.button({ text: "Clear all denies", disabled: disabled || denies.length === 0, onPress: view.Handler(() => clearAllDenies(selected)) })]),
        ...denies.map((d) => ui.row({ gap: 8 }, [ui.text(`${d.harnessId} · ${d.action} · ${d.resource}`), ui.button({ text: `Clear deny ${d.id}`, disabled, onPress: view.Handler(() => mutate("providers.permissions.clearDeny", { id: d.id })) })])),
      ]))
    } else if (!state.loading && rpcOk) overview.push(ui.text("No ACP harness providers were reported."))
    if (state.capabilities.canAddHarness) {
      overview.push(ui.col({ gap: 6 }, [
        ui.text("Add registry harness"), ui.field({ label: "Registry agent id or command", editor: addTargetEditor, placeholder: "agent id or command", disabled }),
        ui.field({ label: "Display name", editor: addDisplayEditor, placeholder: "Optional display name", disabled }), ui.button({ text: "Add harness", disabled, onPress: view.Handler(() => addProvider()) }),
      ]))
    }
    const children: UiNode[] = [ui.settingsRow({ id: SETTINGS_PAGE_ID, title: "ACP Harnesses", description: OVERVIEW_DESC }, focusedRow(state.focusedEntry === SETTINGS_PAGE_ID, ui.col({ gap: 6 }, overview)))]
    if (selected !== undefined) {
      children.push(ui.settingsRow({ id: RUNTIME_ENTRY_ID, title: "ACP harness runtime & sign-in", description: RUNTIME_DESC }, focusedRow(state.focusedEntry === RUNTIME_ENTRY_ID, runtimeRow(view, selected))))
      children.push(ui.settingsRow({ id: ENV_ENTRY_ID, title: "ACP harness environment variables", description: ENV_DESC }, focusedRow(state.focusedEntry === ENV_ENTRY_ID, envRow(view, selected))))
    }
    return ui.col({ gap: 12 }, children)
  }
  ctx.AddSettingsPage({
    id: SETTINGS_PAGE_ID, title: "ACP Harnesses", description: OVERVIEW_DESC, icon: "console",
    entries: [
      { id: SETTINGS_PAGE_ID, title: "ACP Harnesses", description: OVERVIEW_DESC, keywords: "steward acp harness agent devin antigravity claude cursor copilot oauth" },
      { id: RUNTIME_ENTRY_ID, title: "ACP harness runtime & sign-in", description: RUNTIME_DESC, keywords: "oauth sign-in logout switch account binary path bridge isolation from-source update connect" },
      { id: ENV_ENTRY_ID, title: "ACP harness environment variables", description: ENV_DESC, keywords: "env environment api key secret variables" },
    ],
    render: (view, props) => view.Memo("steward-acp-harnesses-page", `${redraw.Version()}:${props.target ?? ""}`, () => {
      if (!initialLoadStarted) { initialLoadStarted = true; if (rpcAvailable(ctx)) Promise.resolve().then(() => refresh()) }
      applyTarget(props.target); return buildPage(view)
    }),
  })
}
module.exports = plugin.defineWindow((ctx: WindowContext) => setupWindow(ctx))
