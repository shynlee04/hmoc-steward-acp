import type { Plugin } from "@opencode/plugin/tui"
import { For, Show } from "solid-js"
import {
  harnessUiDescriptor,
  signInMethodTitleFor,
} from "../harness-ui-descriptors"
import type { ProviderPermissionDenyView, ProviderSummaryView } from "../protocol/provider-rpc"
import {
  accountOwnershipLabel,
  authStatusLabel as formatAuthStatusLabel,
  authStatusTone,
  formatBillingModeLabel,
  formatBridgeModeLabel,
} from "../protocol/provider-ui-format"
import type { PendingTuiAuth } from "./providers-state"

export const authStatusLabel = (summary: ProviderSummaryView): string =>
  formatAuthStatusLabel(summary, "compact", harnessUiDescriptor(summary.harnessId).fallbackAccountLabel?.compact)

export const harnessGlyph = (harnessId: string): string => harnessUiDescriptor(harnessId).glyph

export interface ProvidersDetailProps {
  readonly ctx: Plugin.Context
  readonly provider: ProviderSummaryView
  readonly pendingAuth: PendingTuiAuth | undefined
  readonly denies?: readonly ProviderPermissionDenyView[]
  readonly canApplyUpdate?: boolean
  readonly canUpdateFromSource?: boolean
}

export function ProvidersDetailPane(props: ProvidersDetailProps) {
  const theme = () => props.ctx.theme
  const baseColor = () => theme().text.base
  const mutedColor = () => theme().text.muted
  const accentColor = () => theme().text.action.primary.base
  const okColor = () => theme().text.feedback?.success?.base ?? accentColor()
  const warnColor = () => theme().text.feedback?.warning?.base ?? mutedColor()
  const errColor = () => theme().text.feedback?.error?.base ?? mutedColor()
  const borderColor = () => theme().border.base

  const p = () => props.provider
  const pending = () =>
    props.pendingAuth !== undefined && props.pendingAuth.harnessId === p().harnessId
      ? props.pendingAuth
      : undefined
  const canApplyUpdate = () => props.canApplyUpdate ?? (p().canApplyUpdate ?? false)
  const canFromSource = () => props.canUpdateFromSource ?? (p().canUpdateFromSource ?? false)

  const statusColor = () => {
    const tone = authStatusTone(p())
    return tone === "success" ? okColor() : tone === "error" ? errColor() : warnColor()
  }

  return (
    <box
      border
      borderStyle="rounded"
      borderColor={borderColor()}
      title={`Runtime · ${p().displayName}`}
      titleColor={baseColor()}
      flexDirection="column"
      flexGrow={1}
      paddingX={1}
      gap={1}
    >
      <box flexDirection="row" justifyContent="space-between" gap={1}>
        <text fg={baseColor()}>
          {harnessGlyph(p().harnessId)} <b>{p().displayName}</b>{" "}
          <span style={{ fg: mutedColor() }}>
            {p().version !== null ? `v${p().version}` : "unversioned"}
          </span>
        </text>
        <text fg={p().enabled ? okColor() : mutedColor()}>
          {p().enabled ? "[ON]" : "[OFF]"}
        </text>
      </box>

      <box flexDirection="column">
        <text fg={mutedColor()}>
          {"Sign-in [a]: "}
          <span style={{ fg: baseColor() }}>{signInMethodTitleFor(p())}</span>
          {" · "}
          <span style={{ fg: statusColor() }}>{authStatusLabel(p())}</span>
          <Show when={p().billingMode !== undefined}>
            {" · Billing: "}
            <span style={{ fg: baseColor() }}>{formatBillingModeLabel(p().billingMode!)}</span>
          </Show>
        </text>
        <Show when={p().signInGuidance !== undefined && p().signInGuidance !== ""}>
          <text fg={mutedColor()}>
            {p().signInGuidance}
          </text>
        </Show>
        <Show when={p().accounts.length > 0}>
          <text fg={mutedColor()}>
            {"Accounts: "}
            <span style={{ fg: baseColor() }}>
              {p().accounts
                .map((a) => `${a.active ? "● " : "○ "}${a.label} [${accountOwnershipLabel(a.ownership)}]`)
                .join("  ")}
            </span>
          </text>
        </Show>
        <Show when={pending()}>
          {(pend) => (
            <box flexDirection="column">
              <text fg={warnColor()}>
                {"Pending sign-in: "}
                {pend().url ?? pend().instructions ?? "press [a] to complete"}
              </text>
              <Show when={pend().copyCommand !== undefined && pend().copyCommand !== ""}>
                <text fg={baseColor()}>
                  {"Command: "}
                  {pend().copyCommand}
                </text>
              </Show>
            </box>
          )}
        </Show>
      </box>

      <box flexDirection="column">
        <text fg={mutedColor()}>
          {"Binary path [b]: "}
          <span style={{ fg: baseColor() }}>
            {p().binaryPath ??
              (p().configSources?.binaryPath === "declarative" && p().declarativeBinaryPath
                ? `opencode.json (${p().declarativeBinaryPath})`
                : `auto (${p().detectedBinaryPath ?? "not detected"})`)}
          </span>
          <Show when={p().acpBinarySource !== undefined && p().acpBinarySource !== null && p().acpBinarySource !== ""}>
            {` [${p().acpBinarySource}]`}
          </Show>
        </text>
        <text fg={mutedColor()}>
          {"Subagent access [i]: "}
          <span style={{ fg: baseColor() }}>{formatBridgeModeLabel(p().bridgeMode)}</span>
        </text>
        <Show when={harnessUiDescriptor(p().harnessId).defaultRuntimeVariant !== undefined || p().runtimeVariant !== undefined}>
          <text fg={mutedColor()}>
            {"Runtime variant [m]: "}
            <span style={{ fg: baseColor() }}>{p().runtimeVariant ?? harnessUiDescriptor(p().harnessId).defaultRuntimeVariant ?? "cli"}</span>
          </text>
        </Show>
        <Show when={p().discovery}>
          {(disc) => (
            <text fg={mutedColor()}>
              {"Discovery: "}
              <span style={{ fg: disc().outcome === "observed" ? okColor() : warnColor() }}>
                {disc().outcome}
              </span>
              {disc().detail ? ` — ${disc().detail}` : ""}
            </text>
          )}
        </Show>
        <text fg={mutedColor()}>
          {"Updates [u"}
          {canApplyUpdate() ? "/U" : ""}
          {canFromSource() ? "/f" : ""}
          {"]: "}
          <span style={{ fg: p().updateState.status === "available" ? accentColor() : baseColor() }}>
            {p().updateState.status}
          </span>
          {p().updateState.availableVersion ? ` (v${p().updateState.availableVersion})` : ""}
          {p().updateState.message ? ` — ${p().updateState.message}` : ""}
        </text>
      </box>

      <box flexDirection="column" border={["top"]} borderColor={borderColor()} paddingTop={1}>
        <text fg={baseColor()}>
          <b>Environment [v]</b>{" "}
          <span style={{ fg: mutedColor() }}>({p().env.length})</span>
        </text>
        <Show
          when={p().env.length > 0}
          fallback={<text fg={mutedColor()}>No variables configured. Press [v] to add one.</text>}
        >
          <For each={p().env}>
            {(entry) => (
              <text fg={mutedColor()}>
                <span style={{ fg: baseColor() }}>{entry.key}</span>
                {" = "}
                {entry.isSecret ? "•••••••• (secret)" : entry.value ?? ""}
                {" ["}
                {entry.scope.kind === "harness" ? entry.scope.harnessId : "global"}
                {"]"}
              </text>
            )}
          </For>
        </Show>
        <text fg={mutedColor()}>
          Sensitive values are stored separately and never returned to the app.
        </text>
      </box>

      <box flexDirection="column" border={["top"]} borderColor={borderColor()} paddingTop={1}>
        <text fg={baseColor()}>
          <b>Permission denies [d]</b>{" "}
          <span style={{ fg: mutedColor() }}>({(props.denies ?? []).length})</span>
        </text>
        <Show
          when={(props.denies ?? []).length > 0}
          fallback={<text fg={mutedColor()}>No saved permission denies for this harness.</text>}
        >
          <For each={props.denies ?? []}>
            {(entry) => (
              <text fg={mutedColor()}>
                <span style={{ fg: baseColor() }}>{entry.action}</span>
                {": "}
                {entry.resource}
                {" ["}
                {entry.accountId}
                {"]"}
              </text>
            )}
          </For>
        </Show>
      </box>
    </box>
  )
}
