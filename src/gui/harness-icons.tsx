/** @jsxImportSource solid-js */
import { Match, Switch } from "solid-js"

export function HarnessIcon(props: { readonly harnessId: string }) {
  return (
    <Switch
      fallback={
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="2.5" stroke="#94a3b8" stroke-width="1.4" />
          <path d="M5.25 6.25L7.5 8L5.25 9.75" stroke="#94a3b8" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
          <path d="M8.75 9.75H10.75" stroke="#94a3b8" stroke-width="1.4" stroke-linecap="round" />
        </svg>
      }
    >
      <Match when={props.harnessId === "antigravity"}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M3.2 12.6L7.35 3.1C7.6 2.52 8.4 2.52 8.65 3.1L12.8 12.6"
            stroke="#38bdf8"
            stroke-width="1.75"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          <path
            d="M5.4 10.6C6.4 9.55 7.2 9.1 8 9.1C8.8 9.1 9.6 9.55 10.6 10.6"
            stroke="#60a5fa"
            stroke-width="1.5"
            stroke-linecap="round"
          />
        </svg>
      </Match>
      <Match when={props.harnessId === "devin"}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="5.2" cy="5.2" r="2.2" fill="#34d399" />
          <circle cx="10.8" cy="5.2" r="2.2" fill="#2dd4bf" />
          <circle cx="8" cy="10.8" r="2.2" fill="#10b981" />
          <path d="M6.8 6.4L9.2 6.4M6.1 7.2L7.3 9.1M9.9 7.2L8.7 9.1" stroke="#34d399" stroke-width="1.2" stroke-linecap="round" />
        </svg>
      </Match>
      <Match when={props.harnessId === "claude-acp"}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M8 2V14M2 8H14M3.8 3.8L12.2 12.2M12.2 3.8L3.8 12.2"
            stroke="#fb923c"
            stroke-width="1.5"
            stroke-linecap="round"
          />
        </svg>
      </Match>
      <Match when={props.harnessId === "cursor"}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M8 1.8L13.5 4.95V11.05L8 14.2L2.5 11.05V4.95L8 1.8Z"
            stroke="#e2e8f0"
            stroke-width="1.35"
            stroke-linejoin="round"
          />
          <path d="M8 8L13.2 5.1M8 8L2.8 5.1M8 8V14" stroke="#94a3b8" stroke-width="1.2" />
        </svg>
      </Match>
      <Match when={props.harnessId === "github-copilot"}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <rect x="2.2" y="4.8" width="11.6" height="6.8" rx="3.2" stroke="#a78bfa" stroke-width="1.4" />
          <circle cx="6" cy="8.2" r="1.15" fill="#c4b5fd" />
          <circle cx="10" cy="8.2" r="1.15" fill="#c4b5fd" />
          <path d="M5.2 4.8L6.2 3.2H9.8L10.8 4.8" stroke="#a78bfa" stroke-width="1.2" stroke-linejoin="round" />
        </svg>
      </Match>
    </Switch>
  )
}
