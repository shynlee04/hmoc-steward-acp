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
import { packageRunnerArgv } from "../../launch-command-match"
import { GITHUB_COPILOT_DETECT } from "./detect.mjs"
import { copilotDialect } from "./dialect"
import { GITHUB_COPILOT_PERMISSION_METADATA } from "./metadata"

const COPILOT_LS_PACKAGE = "@github/copilot-language-server@1.582.0"

const resolution = GITHUB_COPILOT_DETECT.resolution
const copilotCliVersion = GITHUB_COPILOT_DETECT.declared ?? "1.0.129"
const copilotCliPackage = `${resolution.installPackage ?? "@github/copilot"}@${copilotCliVersion}`
const defaultCommand = resolution.defaultCommand ?? "copilot"
const variantCommandName = resolution.variantCommand ?? "copilot-language-server"
const acpSubcommand = resolution.acpSubcommand ?? ["--acp"]

const copilotArgvFor = (
  bin: string,
  runtimeVariant: "cli" | "language-server" | undefined,
  discovered?: string,
): readonly string[] => {
  const pkg = runtimeVariant === "language-server" ? COPILOT_LS_PACKAGE : copilotCliPackage
  return packageRunnerArgv(bin, pkg, acpSubcommand, discovered)
}

export const GITHUB_COPILOT_AUTH_MOUNT: AuthMountDescriptor = Object.freeze({
  requiredSubdirs: Object.freeze(["config", "data"]),
  classifyBinaryVariant: () => "vendor-cli",
  resolveMount: ({ accountDir, platform }) => {
    const p = pathFor(platform)
    const winEnv: Readonly<Record<string, string>> = isWindowsPlatform(platform)
      ? { APPDATA: p.join(accountDir, "appdata"), LOCALAPPDATA: p.join(accountDir, "localappdata") }
      : {}
    return {
      ok: true,
      env: {
        COPILOT_HOME: accountDir,
        XDG_CONFIG_HOME: p.join(accountDir, "config"),
        XDG_DATA_HOME: p.join(accountDir, "data"),
        ...winEnv,
      },
      extraArgs: [],
    }
  },
})

export const GITHUB_COPILOT_SIGN_IN: HarnessCliCommandSpec = Object.freeze({
  target: Object.freeze({ kind: "variant-cli" }),
  args: Object.freeze(["login"]),
  stripArgvFlags: Object.freeze(["--acp"]),
})

export const GITHUB_COPILOT_SIGN_OUT: HarnessSignOutSpec = Object.freeze({
  kind: "cli",
  target: Object.freeze({ kind: "variant-cli" }),
  args: Object.freeze(["logout"]),
  stripArgvFlags: Object.freeze(["--acp"]),
  isolatedOnly: true,
})

export const githubCopilotProfile: HarnessProfile & {
  readonly id: "github-copilot"
  readonly provider: "github-copilot-acp"
} = {
  id: "github-copilot",
  // OpenCode V2 ships a built-in HTTP provider named `"github-copilot"`, so the
  // ACP Harness claims `"github-copilot-acp"` to leave it untouched.
  provider: "github-copilot-acp",
  sentinelModel: "nd-delegate",
  internalAgent: "github-copilot-delegate",
  badge: "Copilot · ",
  options: { bin: resolution.optionBin ?? undefined },
  launch: {
    envOverride: resolution.envOverride ?? "COPILOT_ACP_BIN",
    precedence: resolution.precedence,
    acpVersion: copilotCliVersion,
    defaultCommand,
    variantCommand: (runtimeVariant) => (runtimeVariant === "language-server" ? variantCommandName : defaultCommand),
    fallbackCommands: resolution.fallbackCommands ?? ["npx"],
    homeFallback: resolution.homeFallback ?? [],
    argv: (bin, discovered) => copilotArgvFor(bin, "cli", discovered),
    variantArgv: (bin, runtimeVariant, discovered) => copilotArgvFor(bin, runtimeVariant, discovered),
  },
  dialect: copilotDialect,
  ...permissionModesFor(GITHUB_COPILOT_PERMISSION_METADATA),
  harnessOwnedPolicy: true,
  modelFacet: true,
  thinkingFacet: true,
  effortOptionIds: ["reasoning_effort", "effort", "thought_level", "thinking"],
  effortVocabulary: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  effortSelection: "strict-facet",
  defaultOutputLimit: DEFAULT_HARNESS_OUTPUT_LIMIT,
  observation: { tool: "github-copilot-observation", metaKey: "github-copilot", permissionPrefix: "github-copilot-" },
  pluginSignIn: true,
  accountIsolation: {
    canonicalEnvVar: "COPILOT_GITHUB_TOKEN",
    envVars: ["COPILOT_GITHUB_TOKEN", "GH_COPILOT_TOKEN", "GITHUB_COPILOT_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"],
    signInLabel: resolution.signInLabel ?? "copilot login",
    mountLayout: GITHUB_COPILOT_AUTH_MOUNT,
    sharedKeychainPlatforms: ["darwin"],
  },
  signInAction: GITHUB_COPILOT_SIGN_IN,
  signOutAction: GITHUB_COPILOT_SIGN_OUT,
  supplyChain: {
    proprietaryClosedCli: true,
    supportsOpenSourceUpdate: false,
    defaultRuntimeVariant: resolution.defaultRuntimeVariant ?? "cli",
  },
  copy: {
    signIn: "sign in with GitHub Copilot",
    signOut: "copilot logout",
    install: `install ${copilotCliPackage} or set COPILOT_ACP_BIN`,
    providerName: "GitHub Copilot",
    modelName: "GitHub Copilot delegate (foreign session default)",
    agentDescription:
      "Delegate a task to GitHub Copilot: runs it in a native Copilot ACP session (the foreign session's own default model) and streams the result back as this child session.",
  },
} satisfies BuiltinHarnessProfileDeclarationFor<
  "github-copilot",
  "github-copilot-acp",
  | "parameterizedModelPicker"
  | "subagentQuotaFailover"
  | "crossAccountLoadPatterns"
  | "defaultRank"
  | "clientFsTakeover"
  | "mcpBridge",
  "autoDownloadAllowed" | "unverifiedDownloadRefusal" | "pinnedArchives"
>
