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
import { CLAUDE_ACP_DETECT } from "./detect.mjs"
import { claudeAcpDialect } from "./dialect"
import { CLAUDE_ACP_PERMISSION_METADATA } from "./metadata"

export const CLAUDE_ACP_AUTH_MOUNT: AuthMountDescriptor = Object.freeze({
  requiredSubdirs: Object.freeze([]),
  classifyBinaryVariant: () => "vendor-cli",
  resolveMount: ({ accountDir, platform }) => {
    const p = pathFor(platform)
    const winEnv: Readonly<Record<string, string>> = isWindowsPlatform(platform)
      ? { APPDATA: p.join(accountDir, "appdata"), LOCALAPPDATA: p.join(accountDir, "localappdata") }
      : {}
    return {
      ok: true,
      env: { CLAUDE_CONFIG_DIR: accountDir, ...winEnv },
      extraArgs: [],
    }
  },
})

export const CLAUDE_ACP_SIGN_IN: HarnessCliCommandSpec = Object.freeze({
  target: Object.freeze({ kind: "cli-companion" }),
  args: Object.freeze(["auth", "login"]),
})

export const CLAUDE_ACP_SIGN_OUT: HarnessSignOutSpec = Object.freeze({
  kind: "cli",
  target: Object.freeze({ kind: "cli-companion" }),
  args: Object.freeze(["auth", "logout"]),
  isolatedOnly: true,
})

const resolution = CLAUDE_ACP_DETECT.resolution
const acpVersion = CLAUDE_ACP_DETECT.declared ?? "0.118.1"
const acpPackage = resolution.installPackage ?? "@agentclientprotocol/claude-agent-acp"
const claudeAcpPackageSpec = `${acpPackage}@${acpVersion}`

export const claudeAcpProfile: HarnessProfile & {
  readonly id: "claude-acp"
  readonly provider: "claude-acp"
} = {
  id: "claude-acp",
  provider: "claude-acp",
  historicalProviders: ["claude-native", "claude"],
  sentinelModel: "nd-delegate",
  internalAgent: "claude-acp-delegate",
  badge: "Claude · ",
  options: { bin: resolution.optionBin ?? undefined },
  launch: {
    envOverride: resolution.envOverride ?? "CLAUDE_ACP_BIN",
    ...(resolution.envOverrideAliases === undefined ? {} : { envOverrideAliases: resolution.envOverrideAliases }),
    precedence: resolution.precedence,
    acpVersion,
    acpPackage,
    bundledCliPackages: ["@anthropic-ai/claude-agent-sdk", "@anthropic-ai/claude-code"],
    defaultCommand: resolution.defaultCommand ?? "claude-agent-acp",
    fallbackCommands: resolution.fallbackCommands ?? ["npx"],
    homeFallback: resolution.homeFallback ?? [],
    cliCompanion: {
      command: "claude",
      homeFallback: [
        { base: "home", relPath: ".local/bin/claude", extensions: [".exe", ".cmd"] },
        { base: "home", relPath: ".claude/local/claude", extensions: [".exe", ".cmd"] },
      ],
    },
    argv: (bin, discovered) => packageRunnerArgv(bin, claudeAcpPackageSpec, [], discovered),
  },
  dialect: claudeAcpDialect,
  ...permissionModesFor(CLAUDE_ACP_PERMISSION_METADATA),
  harnessOwnedPolicy: true,
  modelFacet: true,
  thinkingFacet: true,
  effortOptionIds: ["effort", "thought_level", "thinking"],
  effortVocabulary: ["low", "medium", "high", "xhigh", "max"],
  effortSelection: "strict-facet",
  defaultOutputLimit: DEFAULT_HARNESS_OUTPUT_LIMIT,
  mcpBridge: { toolMeta: { "anthropic/alwaysLoad": true } },
  observation: { tool: "claude-acp-observation", metaKey: "claude-acp", permissionPrefix: "claude-" },
  pluginSignIn: true,
  accountIsolation: {
    canonicalEnvVar: "ANTHROPIC_API_KEY",
    envVars: ["ANTHROPIC_API_KEY"],
    signInLabel: resolution.signInLabel ?? "claude auth login",
    mountLayout: CLAUDE_ACP_AUTH_MOUNT,
  },
  signInAction: CLAUDE_ACP_SIGN_IN,
  signOutAction: CLAUDE_ACP_SIGN_OUT,
  configAliases: resolution.configAliases ?? ["claude"],
  supplyChain: {
    autoDownloadAllowed: true,
    proprietaryClosedCli: false,
    supportsOpenSourceUpdate: true,
    pinnedArchives: {
      "darwin-aarch64": {
        cmd: "./claude-agent-acp",
        archive: "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.118.1/claude-agent-acp-darwin-arm64.zip",
        sha256: "70b58429c886114e06c808ae7f3fa5367999920d2859eceaff6321aa431cabf0",
      },
      "darwin-x86_64": {
        cmd: "./claude-agent-acp",
        archive: "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.118.1/claude-agent-acp-darwin-x64.zip",
        sha256: "e3a36cbbeb9bd322ece5c8acd032a07858ad50a3a2f6b26a796caf1d8d7c54a5",
      },
      "linux-aarch64": {
        cmd: "./claude-agent-acp",
        archive: "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.118.1/claude-agent-acp-linux-arm64.tar.gz",
        sha256: "fe94ba58d0057920098b038c367af9ccf8bdc129cdaaf4f158876b22a54907bb",
      },
      "linux-x86_64": {
        cmd: "./claude-agent-acp",
        archive: "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.118.1/claude-agent-acp-linux-x64.tar.gz",
        sha256: "803c87cf98d0b4e2b2ac14bf7d29b8c95618df77f6be6bf6b6d1170ec6b568d3",
      },
      "linux-aarch64-musl": {
        cmd: "./claude-agent-acp",
        archive: "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.118.1/claude-agent-acp-linux-arm64-musl.tar.gz",
        sha256: "61078c8cdcb82e9ace63b7ab7ba6910e2b5d526069ca95c0ab8615f3d93d771b",
      },
      "linux-x86_64-musl": {
        cmd: "./claude-agent-acp",
        archive: "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.118.1/claude-agent-acp-linux-x64-musl.tar.gz",
        sha256: "a8da9bcf2ef1d717641e1f81a1a5b68747affe0fa0c4271a2a14eed629fd833c",
      },
    },
  },
  copy: {
    signIn: "claude auth login",
    signOut: "claude auth logout",
    install: `install ${claudeAcpPackageSpec} or set CLAUDE_ACP_BIN`,
    providerName: "Claude Agent ACP",
    modelName: "Claude Agent ACP delegate (foreign session default)",
    agentDescription:
      "Delegate a task to Claude Agent ACP: runs it in a native Claude ACP session (the foreign session's own default model) and streams the result back as this child session.",
  },
} satisfies BuiltinHarnessProfileDeclarationFor<
  "claude-acp",
  "claude-acp",
  "parameterizedModelPicker" | "subagentQuotaFailover" | "crossAccountLoadPatterns" | "defaultRank" | "clientFsTakeover",
  "unverifiedDownloadRefusal" | "defaultRuntimeVariant"
>
