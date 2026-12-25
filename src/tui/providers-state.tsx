import type { Plugin } from "@opencode/plugin/tui"
import { batch, createMemo, createRoot, createSignal } from "solid-js"
import { harnessUiDescriptor, supportsFromSourceUi } from "../harness-ui-descriptors"
import {
  STEWARD_PROVIDER_RPC,
  type ProviderAccountView,
  type ProviderBridgeMode,
  type ProviderEnvScope,
  type ProviderPermissionDenyView,
  type ProviderRuntimeCapabilities,
  type ProviderScope,
  type ProviderSummaryView,
} from "../protocol/provider-rpc"
import {
  accountOwnershipLabel,
  formatBridgeModeLabel,
  formatRelativeChecked,
  formatRpcErrorText,
} from "../protocol/provider-ui-format"

export { formatRelativeChecked }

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

const bindRpc = (client: Plugin.Context["client"]) => client.rpc(STEWARD_PROVIDER_RPC)
export type StewardProviderRpcClient = ReturnType<typeof bindRpc>

export type ProvidersNotice = {
  readonly kind: "info" | "success" | "error"
  readonly text: string
}

export type PendingTuiAuth = {
  readonly attemptId: string
  readonly harnessId: string
  readonly mode: "auto" | "code" | "command" | "key" | "external"
  readonly url?: string
  readonly instructions?: string
  readonly copyCommand?: string
}

const projectDirectoryFor = (ctx: Plugin.Context): string | undefined => {
  const fromContext = ctx.location?.directory
  if (typeof fromContext === "string" && fromContext.trim() !== "") return fromContext
  try {
    const def = ctx.data?.location?.default?.()
    if (typeof def?.directory === "string" && def.directory.trim() !== "") return def.directory
  } catch {
    return undefined
  }
  return undefined
}

const resolveRpcClient = (ctx: Plugin.Context): StewardProviderRpcClient | undefined => {
  try {
    const client = ctx.client
    if (client === undefined || typeof client.rpc !== "function") return undefined
    return client.rpc(STEWARD_PROVIDER_RPC)
  } catch {
    return undefined
  }
}

const nextBridgeMode = (mode: ProviderBridgeMode): ProviderBridgeMode =>
  mode === true
    ? "same-provider"
    : mode === "same-provider"
      ? "same-provider-auto"
      : mode === "same-provider-auto"
        ? false
        : true

type AuthAction = "start-oauth" | "start-key" | "start-external" | "complete" | "cancel" | "switch" | "rename" | "logout"

const accountSelectOptions = (accounts: readonly ProviderAccountView[]) =>
  accounts.map((a) => ({
    title: `${a.active ? "● " : "○ "}${a.label} [${accountOwnershipLabel(a.ownership)}]`,
    value: a.accountId,
    description: `${accountOwnershipLabel(a.ownership)} · ${a.recordedAt}`,
  }))

const authMethodOptionsFor = (p: ProviderSummaryView) =>
  p.authMethodOptions !== undefined && p.authMethodOptions.length > 0
    ? p.authMethodOptions
    : harnessUiDescriptor(p.harnessId).authMethodOptions

const buildAuthMenuOptions = (
  p: ProviderSummaryView,
  pending: PendingTuiAuth | undefined,
  localAccounts: readonly ProviderAccountView[],
): Array<{ title: string; value: AuthAction; description?: string }> => {
  const options: Array<{ title: string; value: AuthAction; description?: string }> = []
  if (pending !== undefined && pending.harnessId === p.harnessId) {
    options.push(
      { title: "Complete pending sign-in", value: "complete", description: pending.url ?? pending.copyCommand ?? pending.instructions },
      { title: "Cancel pending sign-in", value: "cancel" },
    )
  }
  const authOptions = authMethodOptionsFor(p)
  const primaryOption = authOptions.find(
    (opt) => opt.value === "oauth-personal" || opt.value === "oauth" || opt.value === "command",
  )
  const apiKeyOption = authOptions.find((opt) => opt.value === "api-key")
  const externalOption = authOptions.find((opt) => opt.value === "external")
  options.push(
    {
      title:
        p.authKind === "oauth-personal"
          ? `Sign in with OAuth — ${primaryOption?.label ?? "Google account (Personal or Enterprise)"}`
          : `Start vendor CLI sign-in${primaryOption ? ` — ${primaryOption.label}` : ""}`,
      value: "start-oauth",
      description: "Steward-local per-account sign-in (works alongside OpenCode /connect)",
    },
    {
      title: apiKeyOption?.label ?? "Set harness API key",
      value: "start-key",
      description: "Stored write-only in isolated secret store",
    },
  )
  if (externalOption !== undefined) {
    options.push({
      title: externalOption.label,
      value: "start-external",
      description: "Run vendor CLI login manually or attach an existing CLI session",
    })
  }
  if (p.accounts.length > 1) {
    options.push({ title: "Switch active account", value: "switch" })
  }
  if (p.accounts.length > 0) {
    options.push({
      title: "Rename saved account",
      value: "rename",
      description:
        localAccounts.length === 0
          ? "Managed via OpenCode /connect (rename in /connect)"
          : "Rename a Steward-local account",
    })
  }
  if (p.authStatus === "signed-in" || p.accounts.length > 0) {
    options.push({
      title: "Sign out / revoke",
      value: "logout",
      description:
        p.accounts.length > 0 && localAccounts.length === 0
          ? "Managed via OpenCode /connect (disconnect in /connect)"
          : "Sign out a Steward-local account",
    })
  }
  return options
}

export function createProvidersTuiState(ctx: Plugin.Context, reopen: () => void) {
  return createRoot((disposeRoot) => {
    const rpc = resolveRpcClient(ctx)
    const projectDirectory = projectDirectoryFor(ctx)
    let disposed = false
    let promptFlowDepth = 0

    const [scope, setScope] = createSignal<ProviderScope>({ kind: "global" })
    const [hostLabel, setHostLabel] = createSignal<string>("local")
    const [lastCheckedAt, setLastCheckedAt] = createSignal<string | null>(null)
    const [providers, setProviders] = createSignal<readonly ProviderSummaryView[]>([])
    const [capabilities, setCapabilities] = createSignal<ProviderRuntimeCapabilities>(DEFAULT_CAPABILITIES)
    const [selectedHarnessId, setSelectedHarnessId] = createSignal<string | undefined>(undefined)
    const [loading, setLoading] = createSignal<boolean>(true)
    const [busy, setBusy] = createSignal<boolean>(false)
    const [unavailable, setUnavailable] = createSignal<string | undefined>(
      rpc === undefined ? "ACP harness RPC client is unavailable in this TUI context." : undefined,
    )
    const [notice, setNotice] = createSignal<ProvidersNotice | undefined>(undefined)
    const [pendingAuth, setPendingAuth] = createSignal<PendingTuiAuth | undefined>(undefined)
    const [permissionDenies, setPermissionDenies] = createSignal<readonly ProviderPermissionDenyView[]>([])

    const selectedProvider = createMemo<ProviderSummaryView | undefined>(() => {
      const list = providers()
      if (list.length === 0) return undefined
      const currentId = selectedHarnessId()
      return (currentId !== undefined ? list.find((p) => p.harnessId === currentId) : undefined) ?? list[0]
    })

    const canAddHarness = (): boolean => capabilities().canAddHarness
    const canApplyUpdateFor = (p: ProviderSummaryView | undefined): boolean =>
      p !== undefined && (p.canApplyUpdate ?? capabilities().canApplyUpdate)
    const canUpdateFromSourceFor = (p: ProviderSummaryView | undefined): boolean =>
      p !== undefined && (p.canUpdateFromSource ?? (capabilities().canUpdateFromSource && supportsFromSourceUi(p.harnessId)))

    const inPromptFlow = (): boolean => promptFlowDepth > 0

    let refreshSeq = 0
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      refreshSeq += 1
      disposeRoot()
    }

    const refresh = async (): Promise<void> => {
      if (disposed) return
      if (rpc === undefined) {
        setLoading(false)
        setUnavailable("ACP harness RPC client is unavailable in this TUI context.")
        return
      }
      const seq = ++refreshSeq
      setLoading(providers().length === 0)
      try {
        const activeScope = scope()
        const res = await rpc["providers.list"]({ scope: activeScope })
        if (disposed || seq !== refreshSeq) return
        const denyRes = typeof rpc["providers.permissions.listDenies"] === "function"
          ? await rpc["providers.permissions.listDenies"](denyFilterForScope(activeScope)).catch(() => ({ denies: EMPTY_DENIES }))
          : { denies: EMPTY_DENIES }
        if (disposed || seq !== refreshSeq) return
        batch(() => {
          setUnavailable(undefined)
          setHostLabel(res.hostLabel)
          setLastCheckedAt(res.lastCheckedAt)
          setProviders(res.providers)
          setCapabilities(res.capabilities ?? DEFAULT_CAPABILITIES)
          setPermissionDenies(denyRes.denies)
          if (res.providers.length > 0 && !res.providers.some((p) => p.harnessId === selectedHarnessId())) {
            setSelectedHarnessId(res.providers[0]!.harnessId)
          }
        })
      } catch (cause) {
        if (disposed || seq !== refreshSeq) return
        setUnavailable(formatRpcErrorText(cause))
      } finally {
        if (!disposed && seq === refreshSeq) setLoading(false)
      }
    }

    const subscribe = (): (() => void) => {
      if (disposed || rpc === undefined) return () => {}
      try {
        return rpc.events.on("providers.changed", () => {
          if (!disposed) void refresh()
        })
      } catch {
        return () => {}
      }
    }

    const runAction = async (work: (client: StewardProviderRpcClient) => Promise<void>): Promise<void> => {
      if (disposed || rpc === undefined || busy()) return
      setBusy(true)
      try {
        await work(rpc)
        if (disposed) return
      } catch (cause) {
        if (disposed) return
        setNotice({ kind: "error", text: formatRpcErrorText(cause) })
      } finally {
        if (!disposed) setBusy(false)
      }
    }

    const withPromptFlow = async (flow: () => Promise<void>): Promise<void> => {
      if (disposed) return
      promptFlowDepth += 1
      try {
        await flow()
      } finally {
        try {
          if (!disposed) reopen()
        } finally {
          promptFlowDepth = Math.max(0, promptFlowDepth - 1)
        }
      }
    }

    const moveSelection = (delta: number): void => {
      if (disposed) return
      const list = providers()
      if (list.length === 0) return
      const current = selectedProvider()
      const idx = current === undefined ? 0 : Math.max(0, list.findIndex((p) => p.harnessId === current.harnessId))
      const next = (idx + delta + list.length) % list.length
      setSelectedHarnessId(list[next]!.harnessId)
    }

    const toggleScope = async (): Promise<void> => {
      if (disposed) return
      if (projectDirectory === undefined) {
        setNotice({ kind: "info", text: "No active project directory — using All projects scope." })
        return
      }
      setScope((prev) => (prev.kind === "global" ? { kind: "project", directory: projectDirectory } : { kind: "global" }))
      await refresh()
    }

    const toggleEnabled = async (): Promise<void> => {
      const p = selectedProvider()
      if (disposed || p === undefined) return
      await runAction(async (client) => {
        const res = await client["providers.setEnabled"]({
          scope: scope(),
          harnessId: p.harnessId,
          enabled: !p.enabled,
        })
        if (disposed) return
        setNotice({
          kind: "success",
          text: `${res.provider.displayName} ${res.provider.enabled ? "enabled" : "disabled"}.`,
        })
        await refresh()
      })
    }

    const cycleBridgeMode = async (): Promise<void> => {
      const p = selectedProvider()
      if (disposed || p === undefined) return
      const next = nextBridgeMode(p.bridgeMode)
      await runAction(async (client) => {
        const res = await client["providers.setBridgeMode"]({
          scope: scope(),
          harnessId: p.harnessId,
          bridge: next,
        })
        if (disposed) return
        setNotice({
          kind: "success",
          text: `${res.provider.displayName} subagent access: ${formatBridgeModeLabel(res.provider.bridgeMode)}.`,
        })
        await refresh()
      })
    }

    const toggleRuntimeVariant = async (): Promise<void> => {
      const p = selectedProvider()
      if (disposed || p === undefined) return
      if (harnessUiDescriptor(p.harnessId).defaultRuntimeVariant === undefined && p.runtimeVariant === undefined) {
        setNotice({ kind: "info", text: `${p.displayName} uses a single ACP runtime variant.` })
        return
      }
      const next = p.runtimeVariant === "language-server" ? "cli" : "language-server"
      await runAction(async (client) => {
        const res = await client["providers.setRuntimeVariant"]({
          scope: scope(),
          harnessId: p.harnessId,
          runtimeVariant: next,
        })
        if (disposed) return
        setNotice({
          kind: "success",
          text: `${res.provider.displayName} runtime variant: ${res.provider.runtimeVariant ?? next}.`,
        })
        await refresh()
      })
    }

    const editBinaryPath = async (): Promise<void> => {
      const p = selectedProvider()
      if (disposed || p === undefined) return
      await withPromptFlow(async () => {
        const value = await ctx.ui.dialog.prompt({
          title: `${p.displayName} — ACP binary path`,
          description: `Leave empty for auto-detect (${p.detectedBinaryPath ?? "none detected"}).`,
          placeholder: p.detectedBinaryPath ?? "/path/to/binary",
          value: p.binaryPath ?? "",
        })
        if (disposed || value === undefined) return
        const trimmed = value.trim()
        await runAction(async (client) => {
          const res = await client["providers.setBinaryPath"]({
            scope: scope(),
            harnessId: p.harnessId,
            binaryPath: trimmed === "" ? null : trimmed,
          })
          if (disposed) return
          setNotice({
            kind: "success",
            text:
              res.provider.binaryPath === null
                ? `${res.provider.displayName} binary path reset to auto-detect.`
                : `${res.provider.displayName} binary path set to ${res.provider.binaryPath}.`,
          })
          await refresh()
        })
      })
    }

    const addProvider = async (): Promise<void> => {
      if (disposed || !canAddHarness()) return
      await withPromptFlow(async () => {
        const agentIdOrCommand = await ctx.ui.dialog.prompt({
          title: "ACP Registry agent ID",
          placeholder: "e.g. claude-acp",
        })
        if (disposed || agentIdOrCommand === undefined || agentIdOrCommand.trim() === "") return
        const displayName = await ctx.ui.dialog.prompt({
          title: "Display name (optional)",
          placeholder: agentIdOrCommand.trim(),
        })
        if (disposed) return
        await runAction(async (client) => {
          const res = await client["providers.add"]({
            scope: scope(),
            source: "registry",
            agentIdOrCommand: agentIdOrCommand.trim(),
            ...(displayName !== undefined && displayName.trim() !== "" ? { displayName: displayName.trim() } : {}),
          })
          if (disposed) return
          setSelectedHarnessId(res.provider.harnessId)
          setNotice({ kind: "success", text: `Added ACP harness ${res.provider.displayName}.` })
          await refresh()
        })
      })
    }

    const checkUpdates = async (): Promise<void> => {
      if (disposed) return
      await runAction(async (client) => {
        const res = await client["providers.checkUpdates"]({})
        if (disposed) return
        setLastCheckedAt(res.checkedAt)
        const availableCount = Object.values(res.updates).filter((u) => u.status === "available").length
        setNotice({
          kind: "info",
          text: availableCount > 0 ? `${availableCount} harness update(s) available.` : "All checked ACP harnesses are up to date.",
        })
        await refresh()
      })
    }

    const applyUpdate = async (fromSource = false): Promise<void> => {
      const p = selectedProvider()
      if (disposed || p === undefined) return
      if (fromSource ? !canUpdateFromSourceFor(p) : !canApplyUpdateFor(p)) return
      await runAction(async (client) => {
        const res = await client["providers.update"]({
          harnessId: p.harnessId,
          ...(fromSource ? { fromSource: true } : {}),
        })
        if (disposed) return
        setNotice({
          kind: res.updateState.status === "error" ? "error" : "success",
          text: res.updateState.message ?? `${p.displayName}: ${res.updateState.status}${res.version ? ` (v${res.version})` : ""}`,
        })
        await refresh()
      })
    }

    const renameAccount = async (harnessId: string, accountId: string, label: string): Promise<void> => {
      const trimmed = label.trim()
      if (disposed || trimmed === "") return
      await runAction(async (client) => {
        const res = await client["providers.auth.renameAccount"]({ harnessId, accountId, label: trimmed })
        if (disposed) return
        setNotice({ kind: "success", text: `Renamed account to ${res.account.label}.` })
        await refresh()
      })
    }

    const pickLocalAccount = async (
      localAccounts: readonly ProviderAccountView[],
      title: string,
    ): Promise<string | undefined> => {
      if (localAccounts.length === 1) return localAccounts[0]?.accountId
      return ctx.ui.dialog.select<string>({
        title,
        options: accountSelectOptions(localAccounts),
      })
    }

    const startSignIn = async (p: ProviderSummaryView, methodIdOverride?: "oauth-personal" | "external"): Promise<void> => {
      let label: string | undefined
      const rawLabel = await ctx.ui.dialog.prompt({
        title: `${p.displayName} — Account label (optional)`,
        placeholder: "e.g. Work or Personal",
      })
      if (disposed) return
      if (rawLabel !== undefined && rawLabel.trim() !== "") label = rawLabel.trim()
      const isolatedProfile = await ctx.ui.dialog.select<boolean>({
        title: `${p.displayName} — CLI credential directory mode`,
        options: [
          { title: "Isolated per-account directory", value: true, description: "Dedicated config dir per account (recommended)" },
          { title: "Shared global CLI profile", value: false, description: "Reuse default system CLI profile" },
        ],
      })
      if (disposed || isolatedProfile === undefined) return
      const methodId = methodIdOverride ?? (p.authKind === "oauth-personal" ? "oauth-personal" : undefined)
      await runAction(async (client) => {
        const started = await client["providers.auth.start"]({
          harnessId: p.harnessId,
          ...(methodId === undefined ? {} : { methodId }),
          ...(label === undefined ? {} : { label }),
          isolatedProfile,
        })
        if (disposed) return
        if (started.status === "signed-in") {
          setPendingAuth(undefined)
          setNotice({ kind: "success", text: `Signed in to ${p.displayName}.` })
          await refresh()
          return
        }
        const copyCommand =
          started.copyCommand !== undefined && started.copyCommand.trim() !== ""
            ? started.copyCommand
            : started.command !== undefined && started.command.length > 0
              ? started.command.join(" ")
              : undefined
        setPendingAuth({
          attemptId: started.attemptId,
          harnessId: started.harnessId,
          mode: started.mode,
          ...(started.url === undefined ? {} : { url: started.url }),
          ...(started.instructions === undefined ? {} : { instructions: started.instructions }),
          ...(copyCommand === undefined ? {} : { copyCommand }),
        })
        setNotice({
          kind: "info",
          text: started.url
            ? `Open URL & press 'a' -> Complete: ${started.url}`
            : copyCommand !== undefined && !(started.instructions ?? "").includes(copyCommand)
              ? `${started.instructions ? `${started.instructions} ` : ""}Command: ${copyCommand}`
              : started.instructions ?? "Pending sign-in started; select Complete when ready.",
        })
      })
    }

    const saveApiKey = async (p: ProviderSummaryView): Promise<void> => {
      const apiKeyOption = authMethodOptionsFor(p).find((opt) => opt.value === "api-key")
      const rawLabel = await ctx.ui.dialog.prompt({
        title: `${p.displayName} — Account label (optional)`,
        placeholder: "e.g. Work API key",
      })
      if (disposed) return
      const label = rawLabel !== undefined && rawLabel.trim() !== "" ? rawLabel.trim() : undefined
      const isolatedProfile = await ctx.ui.dialog.select<boolean>({
        title: `${p.displayName} — CLI credential directory mode`,
        options: [
          { title: "Isolated per-account directory", value: true, description: "Mount a dedicated config directory per account" },
          { title: "Shared global CLI profile", value: false, description: "Use default CLI directory with scoped API key" },
        ],
      })
      if (disposed || isolatedProfile === undefined) return
      const apiKey = await ctx.ui.dialog.prompt({
        title: `${p.displayName} — ${apiKeyOption?.label ?? "Harness API key"}`,
        description: "Stored separately as a secret and never returned to the app.",
        placeholder: `Paste ${apiKeyOption?.label ?? "API key"}`,
      })
      if (disposed || apiKey === undefined || apiKey.trim() === "") return
      await runAction(async (client) => {
        await client["providers.auth.start"]({
          harnessId: p.harnessId,
          methodId: "api-key",
          apiKey: apiKey.trim(),
          ...(label === undefined ? {} : { label }),
          isolatedProfile,
        })
        if (disposed) return
        setPendingAuth(undefined)
        setNotice({ kind: "success", text: `API key saved for ${p.displayName}.` })
        await refresh()
      })
    }

    const completePendingSignIn = async (p: ProviderSummaryView, pending: PendingTuiAuth): Promise<void> => {
      const code =
        pending.mode === "code"
          ? await ctx.ui.dialog.prompt({
              title: `${p.displayName} — Authorization code`,
              description: pending.url ? `URL: ${pending.url}` : pending.instructions,
              placeholder: "Paste code or redirect URL",
            })
          : ""
      if (disposed || code === undefined) return
      await runAction(async (client) => {
        const res = await client["providers.auth.complete"]({
          harnessId: p.harnessId,
          attemptId: pending.attemptId,
          ...(code.trim() === "" ? {} : { codeOrRedirect: code.trim() }),
        })
        if (disposed) return
        setPendingAuth(undefined)
        setNotice({ kind: "success", text: `Signed in as ${res.account.label}.` })
        await refresh()
      })
    }

    const cancelPendingSignIn = async (p: ProviderSummaryView, pending: PendingTuiAuth): Promise<void> => {
      await runAction(async (client) => {
        await client["providers.auth.cancel"]({ harnessId: p.harnessId, attemptId: pending.attemptId })
        if (disposed) return
        setPendingAuth(undefined)
        setNotice({ kind: "info", text: `Cancelled sign-in for ${p.displayName}.` })
      })
    }

    const switchActiveAccount = async (p: ProviderSummaryView): Promise<void> => {
      const accountId = await ctx.ui.dialog.select<string>({
        title: `${p.displayName} — Switch ACP account`,
        options: accountSelectOptions(p.accounts),
      })
      if (disposed || accountId === undefined) return
      await runAction(async (client) => {
        const res = await client["providers.auth.switchAccount"]({ harnessId: p.harnessId, accountId })
        if (disposed) return
        setNotice({ kind: "success", text: `Switched account to ${res.activeAccount.label}.` })
        await refresh()
      })
    }

    const renameLocalAccount = async (
      p: ProviderSummaryView,
      localAccounts: readonly ProviderAccountView[],
    ): Promise<void> => {
      if (localAccounts.length === 0) {
        setNotice({
          kind: "info",
          text: `${p.displayName} accounts are managed via OpenCode /connect. Rename them in OpenCode /connect or Settings AccountMenu.`,
        })
        return
      }
      const accountId = await pickLocalAccount(localAccounts, `${p.displayName} — Rename Steward-local account`)
      if (disposed || accountId === undefined) return
      const current = localAccounts.find((a) => a.accountId === accountId)
      const nextLabel = await ctx.ui.dialog.prompt({
        title: `${p.displayName} — Account label`,
        placeholder: current?.label ?? "Account label",
      })
      if (disposed || nextLabel === undefined || nextLabel.trim() === "") return
      await renameAccount(p.harnessId, accountId, nextLabel)
    }

    const logoutAccount = async (
      p: ProviderSummaryView,
      localAccounts: readonly ProviderAccountView[],
    ): Promise<void> => {
      if (p.accounts.length > 0 && localAccounts.length === 0) {
        setNotice({
          kind: "info",
          text: `${p.displayName} accounts are managed via OpenCode /connect. Disconnect them in OpenCode /connect or Settings AccountMenu.`,
        })
        return
      }
      const accountId =
        localAccounts.length > 0
          ? await pickLocalAccount(localAccounts, `${p.displayName} — Sign out Steward-local account`)
          : undefined
      if (disposed || (localAccounts.length > 0 && accountId === undefined)) return
      const targetLabel =
        accountId === undefined ? undefined : (localAccounts.find((a) => a.accountId === accountId)?.label ?? accountId)
      const confirmed = await ctx.ui.dialog.confirm({
        title: targetLabel === undefined ? `Sign out of ${p.displayName}?` : `Sign out ${targetLabel}?`,
        message:
          targetLabel === undefined
            ? "Removes saved Steward-local credentials for this harness."
            : `Removes Steward-local credentials for ${targetLabel} on ${p.displayName}.`,
      })
      if (disposed || confirmed !== true) return
      await runAction(async (client) => {
        await client["providers.auth.logout"]({
          harnessId: p.harnessId,
          ...(accountId === undefined ? {} : { accountId }),
        })
        if (disposed) return
        setPendingAuth(undefined)
        setNotice({
          kind: "success",
          text:
            targetLabel === undefined
              ? `Signed out of ${p.displayName}.`
              : `Signed out ${targetLabel} from ${p.displayName}.`,
        })
        await refresh()
      })
    }

    const manageAuth = async (): Promise<void> => {
      const p = selectedProvider()
      if (disposed || p === undefined) return
      await withPromptFlow(async () => {
        const pending = pendingAuth()
        const localAccounts = p.accounts.filter((a) => a.ownership === "steward-local")
        const action = await ctx.ui.dialog.select<AuthAction>({
          title: `${p.displayName} — ACP Authentication`,
          options: buildAuthMenuOptions(p, pending, localAccounts),
        })
        if (disposed || action === undefined) return
        if (action === "start-oauth") return startSignIn(p)
        if (action === "start-external") return startSignIn(p, "external")
        if (action === "start-key") return saveApiKey(p)
        if (action === "complete" && pending !== undefined && pending.harnessId === p.harnessId) {
          return completePendingSignIn(p, pending)
        }
        if (action === "cancel" && pending !== undefined && pending.harnessId === p.harnessId) {
          return cancelPendingSignIn(p, pending)
        }
        if (action === "switch") return switchActiveAccount(p)
        if (action === "rename") return renameLocalAccount(p, localAccounts)
        if (action === "logout") return logoutAccount(p, localAccounts)
      })
    }

    const addEnvVariable = async (p: ProviderSummaryView): Promise<void> => {
      const key = await ctx.ui.dialog.prompt({
        title: `${p.displayName} — Variable name`,
        placeholder: "e.g. AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
      })
      if (disposed || key === undefined || key.trim() === "") return

      const envScopeChoice = await ctx.ui.dialog.select<ProviderEnvScope>({
        title: `${key.trim()} — Variable scope`,
        options: [
          {
            title: `Per-harness (${p.harnessId} only)`,
            value: { kind: "harness", harnessId: p.harnessId },
            description: "Isolated from sibling harnesses (recommended)",
          },
          {
            title: "Shared global (all harnesses)",
            value: { kind: "shared-global" },
            description: "Explicit opt-in shared across harnesses",
          },
        ],
      })
      if (disposed || envScopeChoice === undefined) return

      const isSecret = await ctx.ui.dialog.select<boolean>({
        title: `${key.trim()} — Sensitivity`,
        options: [
          { title: "Secret (write-only, never echoed)", value: true },
          { title: "Plain text value", value: false },
        ],
      })
      if (disposed || isSecret === undefined) return

      const value = await ctx.ui.dialog.prompt({
        title: `${key.trim()} — Value`,
        description: isSecret
          ? "Sensitive values are stored separately and never returned to the app."
          : "Plain text environment variable value.",
      })
      if (disposed || value === undefined) return

      await runAction(async (client) => {
        await client["providers.env.set"]({ scope: scope(), envScope: envScopeChoice, key: key.trim(), value, isSecret })
        if (disposed) return
        setNotice({ kind: "success", text: `Saved ${key.trim()}.` })
        await refresh()
      })
    }

    const manageEnv = async (): Promise<void> => {
      const p = selectedProvider()
      if (disposed || p === undefined) return
      await withPromptFlow(async () => {
        type EnvAction = { readonly kind: "add" } | { readonly kind: "remove"; readonly key: string; readonly envScope: ProviderEnvScope }
        const action = await ctx.ui.dialog.select<EnvAction>({
          title: `${p.displayName} — Environment variables`,
          options: [
            { title: "+ Add variable", value: { kind: "add" }, description: "Set plain or secret env var" },
            ...p.env.map((e) => ({
              title: `Remove ${e.key}`,
              value: { kind: "remove" as const, key: e.key, envScope: e.scope },
              description: `${e.scope.kind === "harness" ? `harness:${e.scope.harnessId}` : "shared-global"} · ${e.isSecret ? "secret" : e.value ?? ""}`,
            })),
          ],
        })
        if (disposed || action === undefined) return
        if (action.kind === "remove") {
          await runAction(async (client) => {
            await client["providers.env.remove"]({ scope: scope(), envScope: action.envScope, key: action.key })
            if (disposed) return
            setNotice({ kind: "success", text: `Removed ${action.key}.` })
            await refresh()
          })
          return
        }
        await addEnvVariable(p)
      })
    }

    const managePermissionDenies = async (): Promise<void> => {
      const p = selectedProvider()
      if (disposed || p === undefined || rpc === undefined) return
      await withPromptFlow(async () => {
        const activeScope = scope()
        const filter = denyFilterForScope(activeScope, p.harnessId)
        const listed = typeof rpc["providers.permissions.listDenies"] === "function"
          ? await rpc["providers.permissions.listDenies"](filter).catch(() => ({ denies: EMPTY_DENIES }))
          : { denies: EMPTY_DENIES }
        if (disposed) return
        const entries = listed.denies
        if (entries.length === 0) {
          setNotice({ kind: "info", text: `No saved permission denies for ${p.displayName}.` })
          return
        }
        type DenyAction = { readonly kind: "clear-one"; readonly id: string } | { readonly kind: "clear-all" }
        const scopeDesc =
          activeScope.kind === "project"
            ? `Remove all ${entries.length} saved deny rule(s) in ${activeScope.directory} for this Harness`
            : `Remove all ${entries.length} saved deny rule(s) across every project and account for this Harness`
        const choice = await ctx.ui.dialog.select<DenyAction>({
          title: `${p.displayName} — Saved permission denies (${entries.length})`,
          options: [
            ...entries.map((d) => ({
              title: `Clear ${d.action}: ${d.resource}`,
              value: { kind: "clear-one" as const, id: d.id },
              description: `${d.accountId} · ${d.projectRoot}`,
            })),
            { title: `Clear all denies for ${p.displayName}`, value: { kind: "clear-all" as const }, description: scopeDesc },
          ],
        })
        if (disposed || choice === undefined) return
        if (choice.kind === "clear-all") {
          await runAction(async (client) => {
            const res = await client["providers.permissions.clearAllDenies"](filter)
            if (disposed) return
            setNotice({ kind: "success", text: `Cleared ${res.removedCount} saved deny rule(s) for ${p.displayName}.` })
            await refresh()
          })
          return
        }
        await runAction(async (client) => {
          await client["providers.permissions.clearDeny"]({ id: choice.id })
          if (disposed) return
          setNotice({ kind: "success", text: `Cleared saved permission deny for ${p.displayName}.` })
          await refresh()
        })
      })
    }

    return {
      scope,
      projectDirectory,
      hostLabel,
      lastCheckedAt,
      providers,
      capabilities,
      canAddHarness,
      canApplyUpdateFor,
      canUpdateFromSourceFor,
      selectedProvider,
      setSelectedHarnessId,
      loading,
      busy,
      unavailable,
      notice,
      pendingAuth,
      permissionDenies,
      inPromptFlow,
      refresh,
      subscribe,
      moveSelection,
      toggleScope,
      toggleEnabled,
      cycleBridgeMode,
      toggleRuntimeVariant,
      editBinaryPath,
      addProvider,
      checkUpdates,
      applyUpdate,
      renameAccount,
      manageAuth,
      manageEnv,
      managePermissionDenies,
      dispose,
    }
  })
}

export type ProvidersTuiState = ReturnType<typeof createProvidersTuiState>
