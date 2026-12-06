import { Plugin } from "@opencode/plugin/tui"
import { ProvidersDialog } from "./src/tui/providers-dialog"
import { createProvidersTuiState, type ProvidersTuiState } from "./src/tui/providers-state"

export const STEWARD_ACP_TUI_COMMAND_ID = "steward.acp.harnesses"

export default Plugin.define({
  id: "hivemind-steward-oc-devin",
  setup: (ctx: Plugin.Context) => {
    if (typeof ctx?.keymap?.layer !== "function" || typeof ctx?.ui?.dialog?.show !== "function") {
      console.warn("[hmoc-steward-acp] TUI setup skipped: host context missing keymap.layer or ui.dialog.show")
      return
    }
    let sharedState: ProvidersTuiState | undefined

    const disposeSharedState = (): void => {
      sharedState?.dispose()
      sharedState = undefined
    }

    const showProvidersDialog = (currentState: ProvidersTuiState): void => {
      ctx.ui.dialog.show(
        () => <ProvidersDialog ctx={ctx} state={currentState} />,
        () => {
          if (sharedState === currentState && !currentState.inPromptFlow()) {
            disposeSharedState()
          }
        },
      )
      if (typeof ctx.ui.dialog.set === "function") {
        ctx.ui.dialog.set({ size: "xlarge" })
      }
    }

    const openProvidersDialog = (): void => {
      disposeSharedState()
      const currentState = createProvidersTuiState(ctx, () => {
        if (sharedState === currentState) {
          showProvidersDialog(currentState)
        }
      })
      sharedState = currentState
      showProvidersDialog(currentState)
    }

    ctx.keymap.layer(() => ({
      commands: [
        {
          id: STEWARD_ACP_TUI_COMMAND_ID,
          title: "ACP Harnesses",
          description: "Configure Devin, Antigravity, Claude ACP, Cursor, and GitHub Copilot ACP harnesses",
          group: "ACP Harnesses",
          palette: true,
          slash: { name: "acp-harnesses", aliases: ["harnesses", "acp"] },
          run: () => openProvidersDialog(),
        },
      ],
    }))

    return disposeSharedState
  },
})
