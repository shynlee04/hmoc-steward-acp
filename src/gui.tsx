/** @jsxImportSource solid-js */
import { Command, Plugin, SettingsPage, Style, type SetupContext } from "@opencode/plugin/gui"
import { ProvidersSettingsPage } from "./gui/providers-page"
import { STEWARD_ACP_GUI_CSS } from "./gui/styles"

export const STEWARD_ACP_SETTINGS_PAGE_ID = "steward-acp-harnesses"

export default Plugin.define({
  setup(ctx: SetupContext<{}>) {
    if (typeof ctx?.add !== "function") return

    if (Style !== undefined) {
      ctx.add(Style, STEWARD_ACP_GUI_CSS)
    }

    if (SettingsPage !== undefined) {
      ctx.add(SettingsPage, {
        id: STEWARD_ACP_SETTINGS_PAGE_ID,
        title: "ACP Harnesses",
        icon: "console",
        entries: [
          {
            id: STEWARD_ACP_SETTINGS_PAGE_ID,
            title: "ACP Harnesses",
            description: "Configure Devin, Antigravity, Claude ACP, Cursor, and GitHub Copilot ACP harnesses",
            keywords: "steward acp harness agent devin antigravity claude cursor copilot oauth",
          },
          {
            id: "steward-acp-harnesses-runtime",
            title: "ACP harness runtime & sign-in",
            description: "OpenCode /connect and Steward-local multi-account login, account switching, auto-detected binary path, bridge policy, and updates",
            keywords: "oauth sign-in logout switch account binary path bridge isolation from-source update connect",
          },
          {
            id: "steward-acp-harnesses-env",
            title: "ACP harness environment variables",
            description: "Per-harness and shared-global environment variables and write-only secrets",
            keywords: "env environment api key secret variables",
          },
        ],
        render: (input) => <ProvidersSettingsPage ctx={ctx} target={input.target} />,
      })
    }

    if (Command !== undefined) {
      ctx.add(Command, {
        id: "acp-harnesses",
        title: "ACP Harnesses",
        description: "Open dedicated ACP Harnesses settings",
        keywords: "steward acp harnesses agents devin antigravity claude cursor copilot",
        group: "ACP Harnesses",
        section: "model",
        slash: { name: "acp-harnesses" },
        run: () => {
          if (typeof ctx.layout?.settings === "function") {
            ctx.layout.settings(STEWARD_ACP_SETTINGS_PAGE_ID)
          }
        },
      })
    }
  },
})
