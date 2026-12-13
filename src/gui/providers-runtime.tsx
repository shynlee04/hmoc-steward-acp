/** @jsxImportSource solid-js */
import type { Context } from "@opencode/plugin/gui"
import { For, Show, createEffect, createMemo, createSignal, on } from "solid-js"
import {
  authMethodForSummary,
  harnessUiDescriptor,
  type HarnessAuthMethodValue,
} from "../harness-ui-descriptors"
import type { ProviderBridgeMode, ProviderPermissionDenyView, ProviderSummaryView } from "../protocol/provider-rpc"
import { accountOwnershipLabel } from "../protocol/provider-ui-format"

export type RuntimeAuthPending = {
  readonly attemptId: string
  readonly harnessId: string
  readonly mode: "auto" | "code" | "command" | "key" | "external"
  readonly url?: string
  readonly instructions?: string
  readonly command?: readonly string[]
  readonly copyCommand?: string
}

export interface ProvidersRuntimeProps {
  readonly ctx: Context
  readonly provider: ProviderSummaryView
  readonly scopeKey?: string
  readonly scopeKind?: "global" | "project"
  readonly busy: boolean
  readonly pendingAuth: RuntimeAuthPending | undefined
  readonly denies?: readonly ProviderPermissionDenyView[]
  readonly canApplyUpdate?: boolean
  readonly canUpdateFromSource?: boolean
  readonly onSetBinaryPath: (harnessId: string, binaryPath: string | null) => Promise<void>
  readonly onSetBridgeMode: (harnessId: string, bridge: ProviderBridgeMode) => Promise<void>
  readonly onSetRuntimeVariant: (harnessId: string, runtimeVariant: "cli" | "language-server") => Promise<void>
  readonly onCheckUpdates: (harnessId: string) => Promise<void>
  readonly onApplyUpdate: (harnessId: string, fromSource?: boolean) => Promise<void>
  readonly onAuthStart: (input: {
    readonly harnessId: string
    readonly methodId?: string
    readonly label?: string
    readonly apiKey?: string
    readonly isolatedProfile?: boolean
  }) => Promise<void>
  readonly onAuthComplete: (harnessId: string, attemptId: string, codeOrRedirect?: string) => Promise<void>
  readonly onAuthCancel: (harnessId: string, attemptId?: string) => Promise<void>
  readonly onAuthSwitchAccount: (harnessId: string, accountId: string) => Promise<void>
  readonly onAuthRenameAccount: (harnessId: string, accountId: string, label: string) => Promise<void>
  readonly onAuthLogout: (harnessId: string, accountId?: string) => Promise<void>
  readonly onClearDeny?: (id: string) => Promise<void>
  readonly onClearAllDenies?: (harnessId: string) => Promise<void>
}

type BridgeSelectValue = "cross-provider" | "same-provider" | "same-provider-auto" | "disabled"

type PendingSignOutTarget =
  | { readonly kind: "harness" }
  | { readonly kind: "account"; readonly accountId: string; readonly label: string }

const signOutTitle = (target: PendingSignOutTarget, displayName: string): string =>
  target.kind === "account" ? `Sign out ${target.label}?` : `Sign out of ${displayName}?`

const signOutDescription = (target: PendingSignOutTarget, displayName: string): string =>
  target.kind === "account"
    ? `Removes Steward-local credentials for ${target.label} on ${displayName}.`
    : "Removes saved Steward-local credentials for this harness."

const bridgeToSelect = (mode: ProviderBridgeMode): BridgeSelectValue =>
  mode === true ? "cross-provider" : mode === false ? "disabled" : mode === "same-provider-auto" ? "same-provider-auto" : "same-provider"

const selectToBridge = (value: BridgeSelectValue): ProviderBridgeMode =>
  value === "cross-provider" ? true : value === "disabled" ? false : value

export function ProvidersRuntimeSection(props: ProvidersRuntimeProps) {
  const { ctx } = props
  const [binaryDraft, setBinaryDraft] = createSignal(props.provider.binaryPath ?? "")
  const [authMethod, setAuthMethod] = createSignal<HarnessAuthMethodValue>(authMethodForSummary(props.provider))
  const [apiKeyDraft, setApiKeyDraft] = createSignal("")
  const [codeDraft, setCodeDraft] = createSignal("")
  const [showKeyForm, setShowKeyForm] = createSignal(false)
  const [renameTargetId, setRenameTargetId] = createSignal<string | undefined>(undefined)
  const [renameDraft, setRenameDraft] = createSignal("")
  const [confirmSignOut, setConfirmSignOut] = createSignal<PendingSignOutTarget | undefined>(undefined)
  const [newAccountLabel, setNewAccountLabel] = createSignal("")
  const [profileMode, setProfileMode] = createSignal<"isolated" | "global">("isolated")

  const resetKey = createMemo(() => `${props.scopeKey ?? ""}\0${props.provider.harnessId}`)
  createEffect(
    on(
      resetKey,
      () => {
        const p = props.provider
        setBinaryDraft(p.binaryPath ?? "")
        setAuthMethod(authMethodForSummary(p))
        setShowKeyForm(false)
        setRenameTargetId(undefined)
        setRenameDraft("")
        setConfirmSignOut(undefined)
        setNewAccountLabel("")
        setProfileMode("isolated")
        setApiKeyDraft("")
        setCodeDraft("")
      },
      { defer: true },
    ),
  )

  const activeAccount = () => props.provider.accounts.find((a) => a.active) ?? props.provider.accounts[0]
  const activeAccountId = () => activeAccount()?.accountId
  const activeAccountIsConnect = () => activeAccount()?.ownership === "opencode-connect"
  const nonActiveLocalAccounts = () =>
    props.provider.accounts.filter((a) => a.ownership === "steward-local" && a.accountId !== activeAccountId())
  const renameTarget = createMemo(() => {
    const id = renameTargetId()
    if (id === undefined) return undefined
    return props.provider.accounts.find((a) => a.accountId === id && a.ownership === "steward-local")
  })
  const pendingSignOut = createMemo<PendingSignOutTarget | undefined>(() => {
    const target = confirmSignOut()
    if (target === undefined) return undefined
    if (target.kind === "harness") {
      return props.provider.authStatus === "signed-in" && !activeAccountIsConnect() ? target : undefined
    }
    const live = props.provider.accounts.find(
      (a) => a.accountId === target.accountId && a.ownership === "steward-local",
    )
    return live === undefined ? undefined : { kind: "account", accountId: live.accountId, label: live.label }
  })
  const pendingForCurrent = () =>
    props.pendingAuth !== undefined && props.pendingAuth.harnessId === props.provider.harnessId
      ? props.pendingAuth
      : undefined
  const descriptor = createMemo(() => harnessUiDescriptor(props.provider.harnessId))
  const canApplyUpdate = () => props.canApplyUpdate ?? (props.provider.canApplyUpdate ?? false)
  const canFromSource = () => props.canUpdateFromSource ?? (props.provider.canUpdateFromSource ?? false)

  const submitBinary = async () => {
    const trimmed = binaryDraft().trim()
    await props.onSetBinaryPath(props.provider.harnessId, trimmed === "" ? null : trimmed)
  }

  const handleConnect = async () => {
    const method = authMethod()
    if (method === "api-key") {
      setShowKeyForm(true)
      return
    }
    const methodId = method === "oauth" ? undefined : method
    const trimmedLabel = newAccountLabel().trim()
    await props.onAuthStart({
      harnessId: props.provider.harnessId,
      ...(methodId === undefined ? {} : { methodId }),
      ...(trimmedLabel === "" ? {} : { label: trimmedLabel }),
      isolatedProfile: profileMode() === "isolated",
    })
    setNewAccountLabel("")
  }

  const submitApiKey = async () => {
    const trimmed = apiKeyDraft().trim()
    if (trimmed === "") return
    const trimmedLabel = newAccountLabel().trim()
    await props.onAuthStart({
      harnessId: props.provider.harnessId,
      methodId: "api-key",
      apiKey: trimmed,
      ...(trimmedLabel === "" ? {} : { label: trimmedLabel }),
      isolatedProfile: profileMode() === "isolated",
    })
    setApiKeyDraft("")
    setNewAccountLabel("")
    setShowKeyForm(false)
  }

  const submitRenameAccount = async () => {
    const target = renameTarget()
    const trimmed = renameDraft().trim()
    if (target === undefined || target.ownership === "opencode-connect" || trimmed === "") return
    await props.onAuthRenameAccount(props.provider.harnessId, target.accountId, trimmed)
    setRenameTargetId(undefined)
    setRenameDraft("")
  }

  const submitAuthCode = async (pending: RuntimeAuthPending) => {
    const trimmed = codeDraft().trim()
    if (pending.mode === "code" && trimmed === "") return
    await props.onAuthComplete(
      props.provider.harnessId,
      pending.attemptId,
      pending.mode === "code" ? trimmed : undefined,
    )
    setCodeDraft("")
  }

  const cancelPendingAuth = async (pending: RuntimeAuthPending) => {
    await props.onAuthCancel(props.provider.harnessId, pending.attemptId)
    setCodeDraft("")
  }

  const requestSignOutActive = () => {
    if (activeAccountIsConnect()) {
      ctx.toast.show({
        title: "Managed via OpenCode /connect",
        description: "Disconnect this account in OpenCode /connect or Settings AccountMenu.",
        variant: "default",
      })
      return
    }
    const acct = activeAccount()
    setConfirmSignOut(
      acct === undefined
        ? { kind: "harness" }
        : { kind: "account", accountId: acct.accountId, label: acct.label },
    )
  }

  const executeConfirmedSignOut = async (target: PendingSignOutTarget) => {
    await props.onAuthLogout(
      props.provider.harnessId,
      target.kind === "account" ? target.accountId : undefined,
    )
    setConfirmSignOut(undefined)
  }

  return (
    <section class="sacp-section" data-action="steward-acp-harnesses-runtime">
      <div class="sacp-section-head">
        <h3 class="sacp-section-title">Runtime</h3>
        <span class="sacp-card-ver">
          {props.provider.displayName} · {props.provider.version !== null ? `v${props.provider.version}` : "unversioned"}
        </span>
      </div>

      <div class="sacp-row sacp-row--first">
        <div class="sacp-row-copy">
          <div class="sacp-row-title">Sign-in method</div>
          <div class="sacp-row-desc">{descriptor().signInGuidance}</div>
        </div>
        <div class="sacp-row-control">
          <ctx.ui.Select<HarnessAuthMethodValue>
            label="Sign-in method"
            options={descriptor().authMethodOptions}
            value={authMethod()}
            disabled={props.busy}
            onChange={(val) => {
              setAuthMethod(val)
              setShowKeyForm(val === "api-key")
            }}
          />
          <ctx.ui.Button
            variant="neutral"
            size="small"
            disabled={props.busy}
            onClick={() => void handleConnect()}
          >
            {props.provider.authStatus === "signed-in" ? "Add / Reconnect" : "Connect"}
          </ctx.ui.Button>
          <Show when={props.provider.authStatus === "signed-in" || props.provider.accounts.length > 0}>
            <ctx.ui.Button
              variant="ghost-muted"
              size="small"
              disabled={props.busy || activeAccountIsConnect()}
              onClick={requestSignOutActive}
            >
              Sign out
            </ctx.ui.Button>
          </Show>
        </div>
      </div>

      <div class="sacp-row">
        <div class="sacp-row-copy">
          <div class="sacp-row-title">New account options</div>
          <div class="sacp-row-desc">Optional label and credential directory isolation mode applied when adding or connecting an account.</div>
        </div>
        <div class="sacp-row-control">
          <ctx.ui.TextInput
            label="New account label"
            placeholder="Optional account label"
            value={newAccountLabel()}
            disabled={props.busy}
            onInput={setNewAccountLabel}
          />
          <ctx.ui.Select<"isolated" | "global">
            label="Credential directory mode"
            options={[
              { value: "isolated", label: "Isolated per-account directory" },
              { value: "global", label: "Shared global CLI profile" },
            ]}
            value={profileMode()}
            disabled={props.busy}
            onChange={setProfileMode}
          />
        </div>
      </div>

      <Show when={props.provider.accounts.length > 0}>
        <div class="sacp-row">
          <div class="sacp-row-copy">
            <div class="sacp-row-title">
              <span>Active account</span>
              <Show when={activeAccount()}>
                {(acct) => (
                  <span
                    class={
                      acct().ownership === "opencode-connect"
                        ? "sacp-ownership-badge sacp-ownership-badge--connect"
                        : "sacp-ownership-badge sacp-ownership-badge--local"
                    }
                  >
                    {accountOwnershipLabel(acct().ownership)}
                  </span>
                )}
              </Show>
            </div>
            <div class="sacp-row-desc">
              {props.provider.accounts.length} saved ACP account(s) for {props.provider.displayName}. Switching invalidates cached catalogs immediately.
            </div>
            <Show when={activeAccountIsConnect()}>
              <div class="sacp-ownership-note">
                Managed via OpenCode /connect. Rename or disconnect this account in OpenCode /connect or Settings AccountMenu.
              </div>
            </Show>
          </div>
          <div class="sacp-row-control">
            <ctx.ui.Select<string>
              label="Active account"
              options={props.provider.accounts.map((a) => ({
                value: a.accountId,
                label: `${a.label} (${accountOwnershipLabel(a.ownership)})`,
              }))}
              value={activeAccountId()}
              disabled={props.busy}
              onChange={(accountId) => {
                setRenameTargetId(undefined)
                setRenameDraft("")
                setConfirmSignOut(undefined)
                void props.onAuthSwitchAccount(props.provider.harnessId, accountId)
              }}
            />
            <ctx.ui.Button
              variant="ghost-muted"
              size="small"
              disabled={props.busy || activeAccount() === undefined || activeAccountIsConnect()}
              onClick={() => {
                const acct = activeAccount()
                if (acct === undefined || activeAccountIsConnect()) return
                if (renameTargetId() === acct.accountId) {
                  setRenameTargetId(undefined)
                  setRenameDraft("")
                  return
                }
                setRenameDraft(acct.label)
                setRenameTargetId(acct.accountId)
              }}
            >
              Rename
            </ctx.ui.Button>
          </div>
        </div>
        <Show when={nonActiveLocalAccounts().length > 0}>
          <div class="sacp-row">
            <div class="sacp-row-copy">
              <div class="sacp-row-title">Other Steward-local accounts</div>
              <div class="sacp-row-desc">Rename or sign out inactive local accounts without switching the active account.</div>
            </div>
            <div class="sacp-row-control">
              <For each={nonActiveLocalAccounts()}>
                {(acct) => (
                  <>
                    <ctx.ui.Button
                      variant="ghost-muted"
                      size="small"
                      disabled={props.busy}
                      onClick={() => {
                        if (renameTargetId() === acct.accountId) {
                          setRenameTargetId(undefined)
                          setRenameDraft("")
                          return
                        }
                        setRenameDraft(acct.label)
                        setRenameTargetId(acct.accountId)
                      }}
                    >
                      {`Rename ${acct.label}`}
                    </ctx.ui.Button>
                    <ctx.ui.Button
                      variant="ghost-muted"
                      size="small"
                      disabled={props.busy}
                      onClick={() => setConfirmSignOut({ kind: "account", accountId: acct.accountId, label: acct.label })}
                    >
                      {`Sign out ${acct.label}`}
                    </ctx.ui.Button>
                  </>
                )}
              </For>
            </div>
          </div>
        </Show>
      </Show>

      <Show when={pendingSignOut()}>
        {(target) => (
          <div class="sacp-inline-box">
            <div class="sacp-row-title">{signOutTitle(target(), props.provider.displayName)}</div>
            <div class="sacp-row-desc">{signOutDescription(target(), props.provider.displayName)}</div>
            <div class="sacp-row-control" style={{ "justify-content": "flex-start" }}>
              <ctx.ui.Button
                variant="contrast"
                size="small"
                disabled={props.busy}
                onClick={() => void executeConfirmedSignOut(target())}
              >
                Confirm sign out
              </ctx.ui.Button>
              <ctx.ui.Button
                variant="ghost-muted"
                size="small"
                disabled={props.busy}
                onClick={() => setConfirmSignOut(undefined)}
              >
                Cancel sign out
              </ctx.ui.Button>
            </div>
          </div>
        )}
      </Show>

      <Show when={renameTarget()}>
        {(target) => (
          <div class="sacp-inline-box">
            <div class="sacp-row-title">
              {target().active ? "Rename active account" : `Rename ${target().label}`}
            </div>
            <div class="sacp-row-desc">Updates the saved display label for {props.provider.displayName}.</div>
            <div class="sacp-row-control" style={{ "justify-content": "flex-start" }}>
              <ctx.ui.TextInput
                label="Account label"
                placeholder="Account label"
                value={renameDraft()}
                disabled={props.busy}
                onInput={setRenameDraft}
                onSubmit={() => void submitRenameAccount()}
              />
              <ctx.ui.Button
                variant="contrast"
                size="small"
                disabled={props.busy || renameDraft().trim() === ""}
                onClick={() => void submitRenameAccount()}
              >
                Save name
              </ctx.ui.Button>
              <ctx.ui.Button
                variant="ghost-muted"
                size="small"
                disabled={props.busy}
                onClick={() => {
                  setRenameTargetId(undefined)
                  setRenameDraft("")
                }}
              >
                Cancel
              </ctx.ui.Button>
            </div>
          </div>
        )}
      </Show>

      <Show when={showKeyForm()}>
        <div class="sacp-inline-box">
          <div class="sacp-row-title">Harness API key</div>
          <div class="sacp-row-desc">Stored write-only in isolated 0600 secret storage for {props.provider.displayName} only.</div>
          <div class="sacp-row-control" style={{ "justify-content": "flex-start" }}>
            <ctx.ui.TextInput
              label="API key"
              type="password"
              placeholder="Paste API key"
              value={apiKeyDraft()}
              disabled={props.busy}
              onInput={setApiKeyDraft}
              onSubmit={() => void submitApiKey()}
            />
            <ctx.ui.Button
              variant="contrast"
              size="small"
              disabled={props.busy || apiKeyDraft().trim() === ""}
              onClick={() => void submitApiKey()}
            >
              Save key
            </ctx.ui.Button>
            <ctx.ui.Button
              variant="ghost-muted"
              size="small"
              disabled={props.busy}
              onClick={() => {
                setShowKeyForm(false)
                setApiKeyDraft("")
              }}
            >
              Cancel
            </ctx.ui.Button>
          </div>
        </div>
      </Show>

      <Show when={pendingForCurrent()}>
        {(pending) => (
          <div class="sacp-inline-box">
            <div class="sacp-row-title">Complete ACP sign-in</div>
            <div class="sacp-row-desc">
              {pending().instructions ?? "Complete vendor sign-in in your browser or terminal, then confirm."}
            </div>
            <Show when={pending().url}>
              {(url) => (
                <div class="sacp-row-control" style={{ "justify-content": "flex-start" }}>
                  <ctx.ui.Button
                    variant="neutral"
                    size="small"
                    icon="square-arrow-top-right"
                    onClick={() => ctx.system.openExternal(url())}
                  >
                    Open sign-in URL
                  </ctx.ui.Button>
                  <ctx.ui.Button
                    variant="ghost-muted"
                    size="small"
                    icon="copy"
                    onClick={() => void ctx.system.copy(url())}
                  >
                    Copy URL
                  </ctx.ui.Button>
                </div>
              )}
            </Show>
            <Show when={pending().copyCommand ?? pending().command?.join(" ")}>
              {(cmdText) => (
                <div class="sacp-row-control" style={{ "justify-content": "flex-start" }}>
                  <code class="sacp-mono" style={{ "font-size": "12px" }}>{cmdText()}</code>
                  <ctx.ui.IconButton
                    icon="copy"
                    label="Copy command"
                    size="small"
                    onClick={() => void ctx.system.copy(cmdText())}
                  />
                </div>
              )}
            </Show>
            <div class="sacp-row-control" style={{ "justify-content": "flex-start" }}>
              <Show when={pending().mode === "code"}>
                <ctx.ui.TextInput
                  label="Authorization code"
                  placeholder="Paste authorization code"
                  value={codeDraft()}
                  disabled={props.busy}
                  onInput={setCodeDraft}
                  onSubmit={() => void submitAuthCode(pending())}
                />
              </Show>
              <ctx.ui.Button
                variant="contrast"
                size="small"
                disabled={props.busy || (pending().mode === "code" && codeDraft().trim() === "")}
                onClick={() => void submitAuthCode(pending())}
              >
                Complete
              </ctx.ui.Button>
              <ctx.ui.Button
                variant="ghost-muted"
                size="small"
                disabled={props.busy}
                onClick={() => void cancelPendingAuth(pending())}
              >
                Cancel
              </ctx.ui.Button>
            </div>
          </div>
        )}
      </Show>

      <div class="sacp-row">
        <div class="sacp-row-copy">
          <div class="sacp-row-title">Binary path</div>
          <div class="sacp-row-desc">
            {props.provider.detectedBinaryPath !== null
              ? `Custom ACP executable. Leave empty to select automatically (detected: ${props.provider.detectedBinaryPath}).`
              : "Custom ACP executable. Leave empty to select automatically."}
          </div>
        </div>
        <div class="sacp-row-control">
          <ctx.ui.TextInput
            label="Binary path"
            class="sacp-mono"
            placeholder={props.provider.detectedBinaryPath ?? "Auto-detect"}
            value={binaryDraft()}
            disabled={props.busy}
            onInput={setBinaryDraft}
            onSubmit={() => void submitBinary()}
          />
          <ctx.ui.Button
            variant="neutral"
            size="small"
            disabled={props.busy || binaryDraft().trim() === (props.provider.binaryPath ?? "")}
            onClick={() => void submitBinary()}
          >
            Apply
          </ctx.ui.Button>
          <Show when={props.provider.binaryPath !== null}>
            <ctx.ui.Button
              variant="ghost-muted"
              size="small"
              disabled={props.busy}
              onClick={() => {
                setBinaryDraft("")
                void props.onSetBinaryPath(props.provider.harnessId, null)
              }}
            >
              Reset
            </ctx.ui.Button>
          </Show>
        </div>
      </div>

      <div class="sacp-row">
        <div class="sacp-row-copy">
          <div class="sacp-row-title">Subagent access</div>
          <div class="sacp-row-desc">
            Controls whether this ACP harness can delegate to other OpenCode providers or stays scoped to its own provider.
          </div>
        </div>
        <div class="sacp-row-control">
          <ctx.ui.Select<BridgeSelectValue>
            label="Subagent access"
            options={[
              { value: "cross-provider", label: "Cross-provider (all)" },
              { value: "same-provider", label: "Same-provider only" },
              { value: "same-provider-auto", label: "Same-provider (auto)" },
              { value: "disabled", label: "Disabled" },
            ]}
            value={bridgeToSelect(props.provider.bridgeMode)}
            disabled={props.busy}
            onChange={(value) => void props.onSetBridgeMode(props.provider.harnessId, selectToBridge(value))}
          />
        </div>
      </div>

      <Show when={descriptor().defaultRuntimeVariant !== undefined || props.provider.runtimeVariant !== undefined}>
        <div class="sacp-row">
          <div class="sacp-row-copy">
            <div class="sacp-row-title">Runtime variant</div>
            <div class="sacp-row-desc">
              {descriptor().runtimeVariantLabels?.description ?? "Select the harness runtime backend."}
            </div>
          </div>
          <div class="sacp-row-control">
            <ctx.ui.Select<"cli" | "language-server">
              label="Runtime variant"
              options={[...(descriptor().runtimeVariantLabels?.options ?? [
                { value: "cli", label: "CLI" },
                { value: "language-server", label: "Language Server" },
              ])]}
              value={props.provider.runtimeVariant ?? descriptor().defaultRuntimeVariant ?? "cli"}
              disabled={props.busy}
              onChange={(value) => void props.onSetRuntimeVariant(props.provider.harnessId, value)}
            />
          </div>
        </div>
      </Show>

      <Show when={props.provider.discovery}>
        {(disc) => (
          <div class="sacp-row">
            <div class="sacp-row-copy">
              <div class="sacp-row-title">Catalog discovery</div>
              <div class="sacp-row-desc">
                {disc().detail ? `${disc().outcome} — ${disc().detail}` : disc().outcome}
              </div>
            </div>
          </div>
        )}
      </Show>

      <div class="sacp-row">
        <div class="sacp-row-copy">
          <div class="sacp-row-title">Version & updates</div>
          <div class="sacp-row-desc">
            {props.provider.updateState.message ??
              (props.provider.updateState.status === "available" && props.provider.updateState.availableVersion
                ? `Verified update available: v${props.provider.updateState.availableVersion}`
                : props.provider.version !== null
                  ? `Installed v${props.provider.version}`
                  : "Binary version unavailable")}
          </div>
        </div>
        <div class="sacp-row-control">
          <ctx.ui.Button
            variant="ghost-muted"
            size="small"
            busy={props.provider.updateState.status === "checking"}
            disabled={props.busy}
            onClick={() => void props.onCheckUpdates(props.provider.harnessId)}
          >
            Check
          </ctx.ui.Button>
          <Show when={canApplyUpdate() && props.provider.updateState.status === "available"}>
            <ctx.ui.Button
              variant="neutral"
              size="small"
              busy={props.provider.updateState.status === "updating"}
              disabled={props.busy}
              onClick={() => void props.onApplyUpdate(props.provider.harnessId, false)}
            >
              Update
            </ctx.ui.Button>
          </Show>
          <Show when={canFromSource()}>
            <ctx.ui.Button
              variant="ghost-muted"
              size="small"
              disabled={props.busy}
              onClick={() => void props.onApplyUpdate(props.provider.harnessId, true)}
            >
              From source
            </ctx.ui.Button>
          </Show>
        </div>
      </div>

      <Show when={(props.denies ?? []).length > 0}>
        <div class="sacp-row">
          <div class="sacp-row-copy">
            <div class="sacp-row-title">Saved permission denies</div>
            <div class="sacp-row-desc">
              Exact per-account denies persisted by Steward for {props.provider.displayName}. Clearing restores ask-first mediation.
            </div>
            <For each={props.denies ?? []}>
              {(deny) => (
                <div class="sacp-row-control" style={{ "justify-content": "space-between", "margin-top": "4px" }}>
                  <code class="sacp-mono" style={{ "font-size": "12px" }}>{`${deny.action}: ${deny.resource} [${deny.accountId}]`}</code>
                  <ctx.ui.Button
                    variant="ghost-muted"
                    size="small"
                    disabled={props.busy}
                    onClick={() => void props.onClearDeny?.(deny.id)}
                  >
                    {`Clear ${deny.action}`}
                  </ctx.ui.Button>
                </div>
              )}
            </For>
          </div>
          <div class="sacp-row-control">
            <ctx.ui.Button
              variant="ghost-muted"
              size="small"
              disabled={props.busy}
              onClick={() => void props.onClearAllDenies?.(props.provider.harnessId)}
            >
              {props.scopeKind === "project" ? "Clear all denies (this project)" : "Clear all denies (all projects/accounts)"}
            </ctx.ui.Button>
          </div>
        </div>
      </Show>
    </section>
  )
}
