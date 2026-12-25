import type {
  ProviderAccountView,
  ProviderBillingMode,
  ProviderBridgeMode,
  ProviderSummaryView,
} from "./provider-rpc"

export type HarnessAuthStatusTone = "success" | "error" | "warning"

export const accountOwnershipLabel = (ownership: ProviderAccountView["ownership"]): string => {
  switch (ownership) {
    case "opencode-connect":
      return "OpenCode /connect"
    case "steward-local":
      return "Steward local"
  }
}

const hasConfiguredOrDetectedBinary = (
  summary: Pick<ProviderSummaryView, "binaryPath" | "declarativeBinaryPath" | "detectedBinaryPath">,
): boolean =>
  summary.binaryPath !== null ||
  (summary.declarativeBinaryPath !== undefined && summary.declarativeBinaryPath !== null) ||
  summary.detectedBinaryPath !== null

export const authStatusLabel = (
  summary: Pick<ProviderSummaryView, "authStatus" | "accounts" | "binaryPath" | "declarativeBinaryPath" | "detectedBinaryPath">,
  style: "compact" | "detailed" = "compact",
  fallbackAccountLabel?: string,
): string => {
  if (summary.authStatus === "signed-in") {
    const active = summary.accounts.find((account) => account.active)
    if (active !== undefined) return `Authenticated · ${active.label}`
    if (fallbackAccountLabel !== undefined && fallbackAccountLabel.trim() !== "") {
      return `Authenticated · ${fallbackAccountLabel}`
    }
    return "Authenticated"
  }
  if (summary.authStatus === "external") return "Authenticated · CLI session"
  if (summary.authStatus === "signed-out") return "Not authenticated"
  if (!hasConfiguredOrDetectedBinary(summary)) return "CLI not installed"
  return style === "detailed" ? "Sign-in status unknown" : "Status unknown"
}

export const authStatusTone = (
  summary: Pick<ProviderSummaryView, "authStatus">,
): HarnessAuthStatusTone => {
  if (summary.authStatus === "signed-in" || summary.authStatus === "external") return "success"
  if (summary.authStatus === "signed-out") return "error"
  return "warning"
}

export const formatBillingModeLabel = (mode: ProviderBillingMode): string => {
  switch (mode) {
    case "subscription-oauth":
      return "Subscription OAuth"
    case "api-key":
      return "API key (pay-per-token)"
    case "plan-token":
      return "Plan token"
    case "cli-session":
      return "CLI session"
    case "unknown":
      return "Unknown"
  }
}

export const formatBridgeModeLabel = (mode: ProviderBridgeMode): string =>
  mode === true
    ? "cross-provider"
    : mode === false
      ? "disabled"
      : mode === "same-provider-auto"
        ? "same-provider (auto)"
        : "same-provider"

export const formatRelativeChecked = (iso: string | null, prefix?: string, nowMs = Date.now()): string => {
  if (iso === null) return prefix ? "Not checked yet" : "not checked"
  const parsed = Date.parse(iso)
  if (!Number.isFinite(parsed)) return prefix ? `${prefix}${iso}` : iso
  const mins = Math.max(0, Math.floor((nowMs - parsed) / 60_000))
  const rel = mins < 1
    ? "just now"
    : mins < 60
      ? `${mins}m ago`
      : Math.floor(mins / 60) < 24
        ? `${Math.floor(mins / 60)}h ago`
        : iso.slice(0, 10)
  return prefix ? `${prefix}${rel}` : rel
}

export const formatRpcErrorText = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause)
