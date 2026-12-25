import type {
  AuthMountDescriptor,
  HarnessCliCommandSpec,
  HarnessSignOutSpec,
} from "../../core/harness-bundle"
import { permissionModesFor } from "../../core/harness-permission-config"
import { isWindowsPlatform, pathFor } from "../../cross-os-platform"
import {
  DEFAULT_HARNESS_OUTPUT_LIMIT,
  type BuiltinHarnessProfileDeclarationFor,
  type HarnessProfile,
} from "../../harness-profile-types"
import { DEVIN_DETECT } from "./detect.mjs"
import { devinDialect } from "./dialect"
import { DEVIN_PERMISSION_METADATA } from "./metadata"

const windowsAppDataEnv = (accountDir: string, platform: string): Readonly<Record<string, string>> => {
  if (!isWindowsPlatform(platform)) return {}
  const p = pathFor(platform)
  return { APPDATA: p.join(accountDir, "appdata"), LOCALAPPDATA: p.join(accountDir, "localappdata") }
}

export const DEVIN_AUTH_MOUNT: AuthMountDescriptor = Object.freeze({
  requiredSubdirs: Object.freeze(["config", "data"]),
  classifyBinaryVariant: () => "vendor-cli",
  resolveMount: ({ accountDir, platform }) => {
    const p = pathFor(platform)
    return {
      ok: true,
      env: {
        XDG_CONFIG_HOME: p.join(accountDir, "config"),
        XDG_DATA_HOME: p.join(accountDir, "data"),
        ...windowsAppDataEnv(accountDir, platform),
      },
      extraArgs: ["--process-model", "in-process"],
    }
  },
})

export const DEVIN_SIGN_IN: HarnessCliCommandSpec = Object.freeze({
  target: Object.freeze({ kind: "acp-or-default" }),
  args: Object.freeze(["auth", "login"]),
})

export const DEVIN_SIGN_OUT: HarnessSignOutSpec = Object.freeze({
  kind: "cli",
  target: Object.freeze({ kind: "acp-or-default" }),
  args: Object.freeze(["auth", "logout"]),
  isolatedOnly: true,
})

const resolution = DEVIN_DETECT.resolution
const defaultCommand = resolution.defaultCommand ?? "devin"
const acpSubcommand = resolution.acpSubcommand ?? ["acp"]
const homeFallback = resolution.homeFallback ?? []

export const devinProfile: HarnessProfile & {
  readonly id: "devin"
  readonly provider: "devin"
} = {
  id: "devin",
  provider: "devin",
  historicalProviders: ["devin-native"],
  sentinelModel: "nd-delegate",
  internalAgent: "devin-delegate",
  badge: "Devin · ",
  options: { bin: resolution.optionBin ?? undefined },
  launch: {
    envOverride: resolution.envOverride ?? "DEVIN_BIN",
    precedence: resolution.precedence,
    defaultCommand,
    homeFallback,
    cliCompanion: {
      command: defaultCommand,
      homeFallback,
    },
    argv: (bin) => [bin, ...acpSubcommand],
  },
  dialect: devinDialect,
  ...permissionModesFor(DEVIN_PERMISSION_METADATA),
  harnessOwnedPolicy: true,
  modelFacet: true,
  thinkingFacet: true,
  effortOptionIds: ["thought_level", "thinking_level", "thinking"],
  effortVocabulary: Object.freeze(["low", "medium", "high", "xhigh", "max"]),
  effortSelection: "encoded-tier-ladder",
  defaultOutputLimit: DEFAULT_HARNESS_OUTPUT_LIMIT,
  observation: { tool: "devin-observation", metaKey: "devin", permissionPrefix: "devin-" },
  pluginSignIn: true,
  accountIsolation: {
    canonicalEnvVar: "WINDSURF_API_KEY",
    envVars: ["WINDSURF_API_KEY", "DEVIN_API_KEY"],
    signInLabel: resolution.signInLabel ?? "devin auth login",
    mountLayout: DEVIN_AUTH_MOUNT,
  },
  signInAction: DEVIN_SIGN_IN,
  signOutAction: DEVIN_SIGN_OUT,
  supplyChain: {
    proprietaryClosedCli: true,
    supportsOpenSourceUpdate: false,
  },
  copy: {
    signIn: "devin auth login",
    signOut: "devin auth logout",
    install: "install the Devin CLI or set DEVIN_BIN",
    providerName: "Devin",
    modelName: "Devin delegate (foreign session default)",
    agentDescription:
      "Delegate a task to Devin: runs it in a native Devin ACP session (the foreign session's own default model) and streams the result back as this child session.",
  },
} satisfies BuiltinHarnessProfileDeclarationFor<
  "devin",
  "devin",
  | "parameterizedModelPicker"
  | "subagentQuotaFailover"
  | "crossAccountLoadPatterns"
  | "defaultRank"
  | "clientFsTakeover"
  | "mcpBridge",
  "autoDownloadAllowed" | "unverifiedDownloadRefusal" | "pinnedArchives" | "defaultRuntimeVariant"
>
