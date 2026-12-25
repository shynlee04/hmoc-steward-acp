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
import { CURSOR_DETECT } from "./detect.mjs"
import { cursorDialect } from "./dialect"
import { CURSOR_PERMISSION_METADATA } from "./metadata"

const GROK_BINARY_BASENAME_RE = /^(?:grok|agent-host)(?:\.(?:exe|cmd|ps1))?$/i
const GROK_BIN_SEGMENT_RE = /[/\\]\.grok[/\\]bin[/\\]/i

const isUnifiedGrokBuildPath = (binaryPath: string, platform: string): boolean => {
  const base = pathFor(platform).basename(binaryPath)
  return GROK_BINARY_BASENAME_RE.test(base) || GROK_BIN_SEGMENT_RE.test(binaryPath)
}

export const CURSOR_AUTH_MOUNT: AuthMountDescriptor = Object.freeze({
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
        CURSOR_CONFIG_DIR: accountDir,
        GROK_HOME: accountDir,
        XDG_CONFIG_HOME: p.join(accountDir, "config"),
        XDG_DATA_HOME: p.join(accountDir, "data"),
        ...winEnv,
      },
      extraArgs: [],
    }
  },
})

const resolution = CURSOR_DETECT.resolution
const defaultCommand = resolution.defaultCommand ?? "cursor-agent"
const acpSubcommand = resolution.acpSubcommand ?? ["acp"]
const commands = resolution.commands ?? ["cursor-agent", "agent", "grok"]
const homeFallback = resolution.homeFallback ?? []

export const CURSOR_SIGN_IN: HarnessCliCommandSpec = Object.freeze<HarnessCliCommandSpec>({
  target: Object.freeze({ kind: "acp-or-default" }),
  args: Object.freeze(["login"]),
  resolveCommand: async ({ resolvedBin, platform, resolveRealpath }) => {
    if (resolvedBin !== null) {
      const base = pathFor(platform).basename(resolvedBin)
      const targetReal = await resolveRealpath(resolvedBin)
      if (isUnifiedGrokBuildPath(resolvedBin, platform) || isUnifiedGrokBuildPath(targetReal, platform)) {
        if (/^grok(?:\.(?:exe|cmd|ps1))?$/i.test(base)) return [resolvedBin, "login"]
        return ["grok", "login"]
      }
      return [resolvedBin, "login"]
    }
    return [defaultCommand, "login"]
  },
})

export const CURSOR_SIGN_OUT: HarnessSignOutSpec = Object.freeze<HarnessSignOutSpec>({
  kind: "cli",
  target: Object.freeze({ kind: "acp-or-default" }),
  args: Object.freeze(["logout"]),
  isolatedOnly: true,
  resolveCommand: async ({ resolvedBin, platform, probeCommand, hasInjectedRunner, resolveRealpath }) => {
    if (resolvedBin !== undefined) {
      const base = pathFor(platform).basename(resolvedBin)
      const targetReal = await resolveRealpath(resolvedBin)
      if (isUnifiedGrokBuildPath(resolvedBin, platform) || isUnifiedGrokBuildPath(targetReal, platform)) {
        if (/^grok(?:\.(?:exe|cmd|ps1))?$/i.test(base)) return [resolvedBin, "logout"]
        const grokBin = probeCommand("grok")
        if (grokBin !== undefined) return [grokBin, "logout"]
        return hasInjectedRunner ? ["grok", "logout"] : undefined
      }
      return [resolvedBin, "logout"]
    }
    const candidates = [...new Set([defaultCommand, ...commands])]
    for (const cmd of candidates) {
      const bin = probeCommand(cmd)
      if (bin !== undefined) return [bin, "logout"]
    }
    return undefined
  },
})

export const cursorProfile: HarnessProfile & {
  readonly id: "cursor"
  readonly provider: "cursor"
} = {
  id: "cursor",
  provider: "cursor",
  historicalProviders: ["cursor-native"],
  sentinelModel: "nd-delegate",
  internalAgent: "cursor-delegate",
  badge: "Cursor · ",
  options: { bin: resolution.optionBin ?? undefined },
  configAliases: resolution.configAliases ?? ["grok-build", "grok"],
  launch: {
    envOverride: resolution.envOverride ?? "CURSOR_AGENT_BIN",
    ...(resolution.envOverrideAliases === undefined ? {} : { envOverrideAliases: resolution.envOverrideAliases }),
    precedence: resolution.precedence,
    acpVersion: CURSOR_DETECT.declared ?? "2026.12.10",
    defaultCommand,
    commands,
    homeFallback,
    cliCompanion: {
      command: defaultCommand,
      homeFallback,
    },
    argv: (bin) => [bin, ...acpSubcommand],
  },
  dialect: cursorDialect,
  ...permissionModesFor(CURSOR_PERMISSION_METADATA),
  harnessOwnedPolicy: true,
  modelFacet: true,
  parameterizedModelPicker: true,
  effortOptionIds: ["reasoning_effort", "effort", "thought_level", "thinking"],
  defaultOutputLimit: DEFAULT_HARNESS_OUTPUT_LIMIT,
  observation: { tool: "cursor-observation", metaKey: "cursor", permissionPrefix: "cursor-" },
  pluginSignIn: true,
  accountIsolation: {
    canonicalEnvVar: "XAI_API_KEY",
    envVars: ["CURSOR_API_KEY", "XAI_API_KEY"],
    populateEnvVars: ["CURSOR_API_KEY", "XAI_API_KEY"],
    signInLabel: resolution.signInLabel ?? "grok login / cursor-agent login",
    mountLayout: CURSOR_AUTH_MOUNT,
  },
  signInAction: CURSOR_SIGN_IN,
  signOutAction: CURSOR_SIGN_OUT,
  supplyChain: {
    autoDownloadAllowed: false,
    proprietaryClosedCli: true,
    supportsOpenSourceUpdate: false,
    unverifiedDownloadRefusal:
      "CS-SEC-03: Cursor / Grok Build upstream ACP registry omits archive sha256; install cursor-agent or grok locally or pin an operator-verified digest receipt.",
  },
  copy: {
    signIn: "grok login (or cursor-agent login)",
    signOut: "grok logout (or cursor-agent logout)",
    install: "install Cursor / Grok Build CLI (cursor-agent / grok) or set CURSOR_AGENT_BIN / GROK_AGENT_BIN",
    providerName: "Cursor / Grok Build",
    modelName: "Cursor / Grok Build delegate (foreign session default)",
    agentDescription:
      "Delegate a task to Cursor / Grok Build: runs it in a native Cursor / Grok Build ACP session (the foreign session's own default model) and streams the result back as this child session.",
  },
} satisfies BuiltinHarnessProfileDeclarationFor<
  "cursor",
  "cursor",
  | "thinkingFacet"
  | "effortVocabulary"
  | "effortSelection"
  | "subagentQuotaFailover"
  | "crossAccountLoadPatterns"
  | "defaultRank"
  | "clientFsTakeover"
  | "mcpBridge",
  "pinnedArchives" | "defaultRuntimeVariant"
>
