/** @jsxImportSource solid-js */
import type { Context } from "@opencode/plugin/gui"
import { For, Show, createEffect, createMemo, createSignal, on } from "solid-js"
import type { ProviderEnvScope, ProviderSummaryView } from "../protocol/provider-rpc"

export interface ProvidersEnvProps {
  readonly ctx: Context
  readonly provider: ProviderSummaryView
  readonly scopeKey?: string
  readonly busy: boolean
  readonly onSetEnv: (input: {
    readonly envScope: ProviderEnvScope
    readonly key: string
    readonly value: string
    readonly isSecret: boolean
  }) => Promise<void>
  readonly onRemoveEnv: (input: {
    readonly envScope: ProviderEnvScope
    readonly key: string
  }) => Promise<void>
}

type EnvScopeChoice = "harness" | "shared-global"

export function ProvidersEnvSection(props: ProvidersEnvProps) {
  const { ctx } = props
  const [adding, setAdding] = createSignal(false)
  const [newKey, setNewKey] = createSignal("")
  const [newValue, setNewValue] = createSignal("")
  const [newScope, setNewScope] = createSignal<EnvScopeChoice>("harness")
  const [newSecret, setNewSecret] = createSignal(false)

  const resetKey = createMemo(() => `${props.scopeKey ?? ""}\0${props.provider.harnessId}`)
  createEffect(
    on(
      resetKey,
      () => {
        setAdding(false)
        setNewKey("")
        setNewValue("")
        setNewScope("harness")
        setNewSecret(false)
      },
      { defer: true },
    ),
  )

  const saveVariable = async () => {
    const key = newKey().trim()
    if (key === "") return
    const envScope: ProviderEnvScope =
      newScope() === "shared-global"
        ? { kind: "shared-global" }
        : { kind: "harness", harnessId: props.provider.harnessId }
    await props.onSetEnv({
      envScope,
      key,
      value: newValue(),
      isSecret: newSecret(),
    })
    setAdding(false)
    setNewKey("")
    setNewValue("")
    setNewSecret(false)
  }

  return (
    <section class="sacp-section" data-action="steward-acp-harnesses-env">
      <div class="sacp-section-head">
        <h3 class="sacp-section-title">Environment</h3>
      </div>

      <div class="sacp-row sacp-row--first">
        <div class="sacp-row-copy">
          <div class="sacp-row-title">Variables</div>
          <div class="sacp-row-desc">
            API keys, base URLs, and other per-instance CLI settings. Defaults to this harness only.
          </div>
        </div>
        <div class="sacp-row-control">
          <ctx.ui.Button
            variant="neutral"
            size="small"
            icon="plus-small"
            disabled={props.busy}
            onClick={() => setAdding((open) => !open)}
          >
            Add variable
          </ctx.ui.Button>
        </div>
      </div>

      <Show when={adding()}>
        <div class="sacp-env-card">
          <div class="sacp-env-line">
            <ctx.ui.TextInput
              label="Variable name"
              class="sacp-mono"
              placeholder="AGY_CLI_FORCE_FILE_TOKEN_STORAGE"
              value={newKey()}
              disabled={props.busy}
              onInput={setNewKey}
            />
            <ctx.ui.Select<EnvScopeChoice>
              label="Variable scope"
              options={[
                { value: "harness", label: `${props.provider.harnessId} only` },
                { value: "shared-global", label: "Shared global" },
              ]}
              value={newScope()}
              disabled={props.busy}
              onChange={setNewScope}
            />
          </div>
          <div class="sacp-env-line">
            <ctx.ui.TextInput
              label="Variable value"
              class="sacp-mono"
              type={newSecret() ? "password" : "text"}
              placeholder={newSecret() ? "Secret value (write-only)" : "Value"}
              value={newValue()}
              disabled={props.busy}
              onInput={setNewValue}
              onSubmit={() => void saveVariable()}
            />
            <ctx.ui.Tooltip value={newSecret() ? "Stored as write-only secret" : "Store as secret"}>
              <ctx.ui.IconButton
                icon="lock"
                label="Toggle secret storage"
                pressed={newSecret()}
                disabled={props.busy}
                onClick={() => setNewSecret((s) => !s)}
              />
            </ctx.ui.Tooltip>
          </div>
          <div class="sacp-row-control" style={{ "justify-content": "flex-start" }}>
            <ctx.ui.Button
              variant="contrast"
              size="small"
              disabled={props.busy || newKey().trim() === ""}
              onClick={() => void saveVariable()}
            >
              Save variable
            </ctx.ui.Button>
            <ctx.ui.Button
              variant="ghost-muted"
              size="small"
              disabled={props.busy}
              onClick={() => setAdding(false)}
            >
              Cancel
            </ctx.ui.Button>
          </div>
        </div>
      </Show>

      <Show
        when={props.provider.env.length > 0}
        fallback={
          <div class="sacp-row-desc">
            No variables configured for {props.provider.displayName}.
          </div>
        }
      >
        <div class="sacp-env-list">
          <For each={props.provider.env}>
            {(entry) => (
              <div class="sacp-env-card">
                <div class="sacp-env-line">
                  <div style={{ display: "flex", "align-items": "center", gap: "8px", "min-width": "0" }}>
                    <span class="sacp-env-key">{entry.key}</span>
                    <span class="sacp-env-scope">
                      {entry.scope.kind === "harness" ? `${entry.scope.harnessId} only` : "shared-global"}
                    </span>
                  </div>
                  <ctx.ui.IconButton
                    icon="close-small"
                    label={`Remove ${entry.key}`}
                    size="small"
                    disabled={props.busy}
                    onClick={() => void props.onRemoveEnv({ envScope: entry.scope, key: entry.key })}
                  />
                </div>
                <div class="sacp-env-line">
                  <span class="sacp-env-val">
                    {entry.isSecret ? "••••••••" : entry.value ?? ""}
                  </span>
                  <Show when={entry.isSecret}>
                    <ctx.ui.Tooltip value="Stored separately as a write-only secret">
                      <ctx.ui.Icon name="lock" size="small" />
                    </ctx.ui.Tooltip>
                  </Show>
                </div>
              </div>
            )}
          </For>
        </div>
      </Show>

      <div class="sacp-env-footer">
        Sensitive values are stored separately and never returned to the app.
      </div>
    </section>
  )
}
