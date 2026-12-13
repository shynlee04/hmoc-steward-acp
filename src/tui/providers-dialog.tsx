import type { Plugin } from "@opencode/plugin/tui"
import { For, Match, Show, Switch, createMemo, onCleanup, onMount } from "solid-js"
import type { ProviderSummaryView } from "../protocol/provider-rpc"
import { authStatusLabel, harnessGlyph, ProvidersDetailPane } from "./providers-detail"
import {
  createProvidersTuiState,
  formatRelativeChecked,
  type ProvidersTuiState,
} from "./providers-state"

export function ProvidersDialog(props: { readonly ctx: Plugin.Context; readonly state?: ProvidersTuiState }) {
  const { ctx } = props
  let ownedState: ProvidersTuiState | undefined
  if (props.state === undefined) {
    const showSelf = () => {
      if (ownedState === undefined) return
      const current = ownedState
      const disposeIfIdle = () => {
        if (!current.inPromptFlow()) current.dispose()
      }
      ctx.ui.dialog.show(
        () => {
          onCleanup(disposeIfIdle)
          return <ProvidersDialog ctx={ctx} state={current} />
        },
        disposeIfIdle,
      )
      if (typeof ctx.ui.dialog.set === "function") {
        ctx.ui.dialog.set({ size: "xlarge" })
      }
    }
    ownedState = createProvidersTuiState(ctx, showSelf)
    const current = ownedState
    onCleanup(() => {
      if (!current.inPromptFlow()) current.dispose()
    })
  }
  const state = props.state ?? ownedState!

  onMount(() => {
    if (typeof ctx.ui.dialog.set === "function") {
      ctx.ui.dialog.set({ size: "xlarge" })
    }
    void state.refresh()
    const unsubscribe = state.subscribe()
    onCleanup(unsubscribe)
  })

  let mounted = true
  onCleanup(() => {
    mounted = false
  })

  const canAdd = createMemo(() => state.canAddHarness())
  const canApplyUpdate = createMemo(() => state.canApplyUpdateFor(state.selectedProvider()))
  const canUpdateFromSource = createMemo(() => state.canUpdateFromSourceFor(state.selectedProvider()))

  ctx.keymap.layer(() => ({
    mode: "modal",
    priority: 50,
    enabled: () => mounted,
    commands: [
      { id: "steward.acp.prev", bind: "up", title: "Previous harness", run: () => state.moveSelection(-1) },
      { id: "steward.acp.prev.k", bind: "k", title: "Previous harness", run: () => state.moveSelection(-1) },
      { id: "steward.acp.next", bind: "down", title: "Next harness", run: () => state.moveSelection(1) },
      { id: "steward.acp.next.j", bind: "j", title: "Next harness", run: () => state.moveSelection(1) },
      { id: "steward.acp.scope", bind: "s", title: "Toggle scope", run: () => void state.toggleScope() },
      { id: "steward.acp.enable", bind: "e", title: "Toggle enable", run: () => void state.toggleEnabled() },
      { id: "steward.acp.auth", bind: "a", title: "Sign-in / Auth", run: () => void state.manageAuth() },
      { id: "steward.acp.bin", bind: "b", title: "Edit binary path", run: () => void state.editBinaryPath() },
      { id: "steward.acp.bridge", bind: "i", title: "Subagent access", run: () => void state.cycleBridgeMode() },
      { id: "steward.acp.variant", bind: "m", title: "Runtime variant", run: () => void state.toggleRuntimeVariant() },
      { id: "steward.acp.env", bind: "v", title: "Environment variables", run: () => void state.manageEnv() },
      { id: "steward.acp.denies", bind: "d", title: "Permission denies", run: () => void state.managePermissionDenies() },
      { id: "steward.acp.update", bind: "u", title: "Check updates", run: () => void state.checkUpdates() },
      ...(canApplyUpdate() ? [{ id: "steward.acp.applyUpdate", bind: "shift+u", title: "Apply selected update", run: () => void state.applyUpdate(false) }] : []),
      ...(canUpdateFromSource() ? [{ id: "steward.acp.fromSource", bind: "f", title: "Update from source", run: () => void state.applyUpdate(true) }] : []),
      ...(canAdd() ? [{ id: "steward.acp.add", bind: "n", title: "Add harness", run: () => void state.addProvider() }] : []),
      { id: "steward.acp.refresh", bind: "r", title: "Refresh", run: () => void state.refresh() },
      { id: "steward.acp.close", bind: "escape", title: "Close", run: () => ctx.ui.dialog.clear() },
    ],
  }))

  const theme = () => ctx.theme
  const baseColor = () => theme().text.base
  const mutedColor = () => theme().text.muted
  const accentColor = () => theme().text.action.primary.base
  const okColor = () => theme().text.feedback?.success?.base ?? accentColor()
  const warnColor = () => theme().text.feedback?.warning?.base ?? mutedColor()
  const errColor = () => theme().text.feedback?.error?.base ?? mutedColor()
  const borderColor = () => theme().border.base
  const raisedBg = () => theme().background.raised.base

  const dotColor = (p: ProviderSummaryView) => {
    if (p.authStatus === "signed-in" || p.authStatus === "external") return okColor()
    if (p.authStatus === "signed-out") return errColor()
    return warnColor()
  }

  const scopeLabel = () => {
    const s = state.scope()
    return s.kind === "global" ? "All projects" : `Project: ${s.directory}`
  }

  const isWide = () => (ctx.renderer?.width ?? 120) >= 92

  return (
    <box flexDirection="column" padding={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between" gap={2}>
        <text fg={baseColor()}>
          <b>Settings / ACP Harnesses</b>{" "}
          <span style={{ fg: mutedColor() }}>[ACP harnesses · multi-account auth]</span>
        </text>
        <text fg={mutedColor()}>
          {scopeLabel()} on {state.hostLabel()} · Checked {formatRelativeChecked(state.lastCheckedAt())}
        </text>
      </box>

      <Switch>
        <Match when={state.unavailable() !== undefined}>
          <box border borderStyle="rounded" borderColor={errColor()} padding={1} flexDirection="column" gap={1}>
            <text fg={errColor()}>
              <b>ACP Harnesses unavailable</b>
            </text>
            <text fg={mutedColor()}>{state.unavailable()}</text>
          </box>
        </Match>
        <Match when={state.loading() && state.providers().length === 0}>
          <text fg={mutedColor()}>Loading ACP harnesses…</text>
        </Match>
        <Match when={state.providers().length === 0}>
          <text fg={mutedColor()}>
            No ACP harnesses registered.{state.canAddHarness() ? " Press [n] to add one." : ""}
          </text>
        </Match>
        <Match when={state.providers().length > 0}>
          <box flexDirection={isWide() ? "row" : "column"} gap={1}>
            <box
              border
              borderStyle="rounded"
              borderColor={borderColor()}
              title="ACP Harnesses"
              titleColor={baseColor()}
              flexDirection="column"
              width={isWide() ? 38 : undefined}
              paddingX={1}
            >
              <For each={state.providers()}>
                {(p) => {
                  const isSelected = () => state.selectedProvider()?.harnessId === p.harnessId
                  return (
                    <box
                      flexDirection="column"
                      backgroundColor={isSelected() ? raisedBg() : undefined}
                      paddingX={1}
                      onMouseDown={() => state.setSelectedHarnessId(p.harnessId)}
                    >
                      <box flexDirection="row" justifyContent="space-between" gap={1}>
                        <text fg={isSelected() ? accentColor() : baseColor()}>
                          {isSelected() ? "▸ " : "  "}
                          {harnessGlyph(p.harnessId)} <b>{p.displayName}</b>{" "}
                          <span style={{ fg: mutedColor() }}>
                            {p.version !== null ? `v${p.version}` : "—"}
                          </span>
                          {p.updateState.status === "available" ? " ↑" : ""}
                        </text>
                        <text fg={p.enabled ? okColor() : mutedColor()}>
                          {p.enabled ? "[ON]" : "[OFF]"}
                        </text>
                      </box>
                      <text fg={dotColor(p)}>
                        {"    ● "}
                        <span style={{ fg: mutedColor() }}>{authStatusLabel(p)}</span>
                      </text>
                    </box>
                  )
                }}
              </For>
              <Show when={state.canAddHarness()}>
                <text fg={mutedColor()}>  + Add harness [n]</text>
              </Show>
            </box>

            <Show when={state.selectedProvider()}>
              {(selected) => (
                <ProvidersDetailPane
                  ctx={ctx}
                  provider={selected()}
                  pendingAuth={state.pendingAuth()}
                  denies={state.permissionDenies().filter((d) => d.harnessId === selected().harnessId)}
                  canApplyUpdate={state.canApplyUpdateFor(selected())}
                  canUpdateFromSource={state.canUpdateFromSourceFor(selected())}
                />
              )}
            </Show>
          </box>
        </Match>
      </Switch>

      <Show when={state.notice() !== undefined}>
        <text
          fg={
            state.notice()!.kind === "error"
              ? errColor()
              : state.notice()!.kind === "success"
                ? okColor()
                : warnColor()
          }
        >
          {state.notice()!.kind === "error" ? "✕ " : state.notice()!.kind === "success" ? "✓ " : "ℹ "}
          {state.notice()!.text}
        </text>
      </Show>

      <text fg={mutedColor()}>
        ↑/↓ select · e on/off · s scope · a auth · b bin · i bridge · m variant · v env · d denies · u check
        {canApplyUpdate() ? " · U update" : ""}
        {canUpdateFromSource() ? " · f src" : ""}
        {canAdd() ? " · n add" : ""}
        {" · r refresh · Esc close"}
      </text>
    </box>
  )
}
