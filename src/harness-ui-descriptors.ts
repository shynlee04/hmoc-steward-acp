import type {
  HarnessAuthMethodOption,
  HarnessAuthMethodValue,
  HarnessUiDescriptor,
} from "./core/harness-bundle"
import { HARNESS_UI_DESCRIPTORS } from "./harness-descriptors.mjs"
import type { ProviderAuthKind, ProviderSummaryView } from "./protocol/provider-rpc"

export type { HarnessAuthMethodOption, HarnessAuthMethodValue, HarnessUiDescriptor }

const DEFAULT_SIGN_IN_GUIDANCE =
  "Sign in through OpenCode /connect for native multi-account management, or use Steward-local per-account storage via the official vendor CLI or a write-only harness-scoped API key."

const FALLBACK_AUTH_OPTIONS: readonly HarnessAuthMethodOption[] = [
  { value: "command", label: "CLI login command" },
  { value: "api-key", label: "API key" },
  { value: "external", label: "Existing CLI session" },
]

const HARNESS_UI_DESCRIPTOR_BY_ID: ReadonlyMap<string, HarnessUiDescriptor> = new Map(
  Object.entries(HARNESS_UI_DESCRIPTORS),
)

export const harnessUiDescriptor = (harnessId: string): HarnessUiDescriptor =>
  HARNESS_UI_DESCRIPTOR_BY_ID.get(harnessId) ?? {
    harnessId,
    glyph: "▸",
    defaultAuthKind: "external",
    defaultAuthMethod: "external",
    authMethodOptions: FALLBACK_AUTH_OPTIONS,
    signInMethodTitle: "Vendor CLI session",
    signInGuidance: DEFAULT_SIGN_IN_GUIDANCE,
    showFromSourceOption: false,
  }

export const supportsFromSourceUi = (harnessId: string): boolean =>
  harnessUiDescriptor(harnessId).showFromSourceOption

export const authKindForHarness = (harnessId: string, pluginSignIn: boolean): ProviderAuthKind =>
  !pluginSignIn ? "external" : (HARNESS_UI_DESCRIPTOR_BY_ID.get(harnessId)?.defaultAuthKind ?? "oauth-browser")

export const signInMethodTitleFor = (
  summary: Pick<ProviderSummaryView, "harnessId" | "authKind">,
): string => {
  const known = HARNESS_UI_DESCRIPTOR_BY_ID.get(summary.harnessId)
  if (known !== undefined && known.defaultAuthKind === "oauth-personal") {
    return known.signInMethodTitle
  }
  if (summary.authKind === "oauth-browser") return "Vendor CLI OAuth"
  if (summary.authKind === "api-key") return "Harness API key"
  return "Vendor CLI session"
}
