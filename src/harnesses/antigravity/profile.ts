import { DEFAULT_EFFORT_OPTION_IDS } from "../../acp-session-core"
import type {
  AuthMountDescriptor,
  HarnessCliCommandSpec,
  HarnessSignOutSpec,
  InteractiveOAuthSpec,
} from "../../core/harness-bundle"
import { permissionModesFor } from "../../core/harness-permission-config"
import {
  isDarwinPlatform,
  pathFor,
  resolveCrossOsEnv,
  resolveManagedAcpBinaryPath,
  windowsAppDataEnv,
  type CrossOsEnv,
} from "../../cross-os-platform"
import type { BuiltinHarnessProfileDeclarationFor, HarnessProfile } from "../../harness-profile-types"
import {
  ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT,
  ANTIGRAVITY_REGISTRY,
  antigravityManagedRoot,
  antigravityPlatform,
  resolveAntigravityBinaryName,
  resolveAntigravityCompanionName,
} from "./artifacts"
import { ANTIGRAVITY_DETECT } from "./detect.mjs"
import { antigravityDialect } from "./dialect"
import { ANTIGRAVITY_PERMISSION_METADATA } from "./metadata"

const resolution = ANTIGRAVITY_DETECT.resolution
const defaultCommand = resolution.defaultCommand ?? "agy"
const appDataDir = ANTIGRAVITY_DETECT.managedArtifactDir ?? "antigravity-acp"

const isLegacyAgyServerBinary = (binaryPath: string, platform: string): boolean =>
  /^agy_acp_server/i.test(pathFor(platform).basename(binaryPath))

const PINNED_REGISTRY_ARGS_BY_BASENAME: ReadonlyMap<string, readonly string[]> = new Map(
  Object.values(ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.targets).flatMap((target) => {
    if (target === undefined) return []
    const base = pathFor("linux").basename(target.cmdRelPath).toLowerCase()
    const entries: Array<[string, readonly string[]]> = [[base, target.args]]
    if (!base.endsWith(".exe")) entries.push([`${base}.exe`, target.args])
    return entries
  }),
)

const pinnedRegistryArgsForBasename = (base: string): readonly string[] | undefined => {
  const exact = PINNED_REGISTRY_ARGS_BY_BASENAME.get(base)
  if (exact !== undefined) return exact
  if (/^cli_windows_[^/\\]+\.exe$/i.test(base)) {
    return ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.targets["windows-x86_64"]?.args ?? ["acp", "--process-per-session"]
  }
  return undefined
}

export const ANTIGRAVITY_AUTH_MOUNT: AuthMountDescriptor = Object.freeze({
  requiredSubdirs: Object.freeze([]),
  classifyBinaryVariant: (binPath, platform) =>
    isLegacyAgyServerBinary(binPath, platform) ? "agy-par" : "agy-cli",
  resolveMount: ({ accountDir, platform, variant, storedVariant, accountLabel, runningBinaryLabel }) => {
    if (variant !== "agy-cli" && variant !== "agy-par") {
      return {
        ok: false,
        reason: `antigravity: unsupported OAuth binary variant "${variant}"`,
      }
    }
    if ((storedVariant === "agy-cli" && variant === "agy-par") || (storedVariant === "agy-par" && variant === "agy-cli")) {
      const acct = accountLabel ?? "active account"
      const binNote = runningBinaryLabel ? ` (${runningBinaryLabel})` : ""
      return {
        ok: false,
        reason: `antigravity: account "${acct}" was signed in with "${storedVariant}" OAuth storage, which conflicts with the active "${variant}" binary${binNote}. Switch the Antigravity binary back to "${storedVariant}" or reconnect this account via /connect or /acp-harnesses.`,
      }
    }
    const winEnv = windowsAppDataEnv(accountDir, platform)
    if (variant === "agy-par") {
      return {
        ok: true,
        env: { GEMINI_HOME: accountDir, AGY_ACP_FORCE_FILE_STORAGE: "1", ...winEnv },
        extraArgs: [],
      }
    }
    return {
      ok: true,
      env: { ...winEnv },
      extraArgs: ["--gemini-dir", accountDir, "--app-data-dir", appDataDir],
    }
  },
})

export const ANTIGRAVITY_SIGN_IN: HarnessCliCommandSpec = Object.freeze<HarnessCliCommandSpec>({
  target: Object.freeze({ kind: "acp-or-default" }),
  args: Object.freeze(["acp", "--login"]),
  acpSubcommand: Object.freeze(["acp", "--login"]),
  resolveCommand: ({ resolvedBin, platform }) => {
    if (resolvedBin === null) {
      return [defaultCommand, "acp", "--login"]
    }
    if (isLegacyAgyServerBinary(resolvedBin, platform)) {
      return [resolvedBin, "--login"]
    }
    return [resolvedBin, "acp", "--login"]
  },
})

export const ANTIGRAVITY_SIGN_OUT: HarnessSignOutSpec = Object.freeze<HarnessSignOutSpec>({
  kind: "acp-rpc",
  acpArgs: Object.freeze(["acp"]),
  skipPlatforms: Object.freeze(["darwin"]),
  requiresIsolatedDir: true,
  supportsVariant: (variant) => variant === "agy-cli",
})

export const ANTIGRAVITY_INTERACTIVE_OAUTH: InteractiveOAuthSpec = Object.freeze<InteractiveOAuthSpec>({
  label: "Google account (Antigravity OAuth)",
  missingUrlError: "Antigravity OAuth did not return an authorization URL",
  buildLaunch: ({ bin, platform, variant, accountDir, mountEnv, mountExtraArgs, isolated }) => {
    if (variant === "agy-par") {
      return {
        argv: [bin, "--login"],
        env: isolated && accountDir !== undefined ? mountEnv : {},
      }
    }
    if (variant !== "agy-cli") {
      throw new Error(`antigravity: unsupported interactive OAuth binary variant "${variant}"`)
    }
    const argv =
      isolated && accountDir !== undefined
        ? [bin, "acp", ...mountExtraArgs, "--login"]
        : [bin, "acp", "--login"]
    return {
      argv,
      env: isolated && accountDir !== undefined ? mountEnv : {},
      ...(isDarwinPlatform(platform)
        ? {
            instructionsNote:
              " Note: macOS Antigravity CLI (>= 1.5.16) shares the macOS Keychain across accounts; multi-account sessions are unisolated and logout skips Keychain revocation.",
          }
        : {}),
    }
  },
})

const hostPlatform = (): string => resolveCrossOsEnv({}).platform
const targetPlatformOfPath = (filePath: string): string =>
  filePath.includes("\\") || /^[A-Za-z]:/.test(filePath) ? "win32" : hostPlatform()

const managedBinFor = (
  env: NodeJS.ProcessEnv = process.env,
  target?: Pick<CrossOsEnv, "platform" | "arch" | "homedir">,
): string | undefined => {
  const ctx = resolveCrossOsEnv({ platform: target?.platform, arch: target?.arch, env, homedir: target?.homedir })
  const row = antigravityPlatform(ctx.platform, ctx.arch)
  if (row?.members === undefined) return undefined
  return resolveManagedAcpBinaryPath(
    antigravityManagedRoot(env, ctx.platform, ctx.homedir, ctx.arch),
    resolveAntigravityBinaryName(ctx.platform),
  )
}
const managedBin = managedBinFor()

export const antigravityProfile: HarnessProfile & {
  readonly id: "antigravity"
  readonly provider: "antigravity"
} = {
  id: "antigravity",
  provider: "antigravity",
  historicalProviders: ["antigravity-native"],
  sentinelModel: "nd-delegate",
  internalAgent: "antigravity-delegate",
  badge: "Antigravity · ",
  options: { bin: resolution.optionBin ?? undefined },
  supplyChain: {
    unverifiedDownloadRefusal:
      "CS-SEC-03: Linux antigravity-acp 1.5.2 archive lacks measured per-member digests; install the Antigravity CLI (`agy acp`) or set AGY_ACP_BIN / harnesses.antigravity.bin.",
  },
  launch: {
    envOverride: resolution.envOverride ?? "AGY_ACP_BIN",
    precedence: resolution.precedence,
    defaultCommand,
    homeFallback: resolution.homeFallback ?? [],
    ...(managedBin === undefined ? {} : { managedInstall: managedBin }),
    managedInstallFor: (env, currentManagedInstall, ctx) =>
      currentManagedInstall !== managedBin ? currentManagedInstall : managedBinFor(env, ctx),
    managedRootFor: (env, ctx) =>
      pathFor(ctx.platform).dirname(antigravityManagedRoot(env, ctx.platform, ctx.homedir, ctx.arch)),
    artifactDependencies: (executable) => {
      const targetPlatform = targetPlatformOfPath(executable)
      const pathApi = pathFor(targetPlatform)
      if (!/^agy_acp_server/.test(pathApi.basename(executable).toLowerCase())) return []
      return [pathApi.join(pathApi.dirname(executable), resolveAntigravityCompanionName(targetPlatform))]
    },
    managedManifest: (platform, arch) => {
      const row = antigravityPlatform(platform, arch)
      if (row?.members === undefined) return undefined
      return { binary: resolveAntigravityBinaryName(platform), members: row.members }
    },
    managedRegistrySnapshot: ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT,
    acpVersion: ANTIGRAVITY_REGISTRY.version,
    acpVersionForTarget: (platform, arch) => antigravityPlatform(platform, arch)?.version ?? ANTIGRAVITY_REGISTRY.version,
    cliCompanion: { command: defaultCommand },
    argv: (bin, discovered, targetPlatform) => {
      const resolvedPlatform = targetPlatform ?? targetPlatformOfPath(bin)
      const canonicalBase = pathFor(resolvedPlatform).basename(bin).toLowerCase()
      if (/^agy_acp_server/.test(canonicalBase)) {
        return [bin, ...(antigravityPlatform(resolvedPlatform)?.args ?? [])]
      }
      if (/^agy(?:$|[.-])/.test(canonicalBase)) {
        return [bin, "acp"]
      }
      const canonicalRegistryArgs = pinnedRegistryArgsForBasename(canonicalBase)
      if (canonicalRegistryArgs !== undefined) {
        return [bin, ...canonicalRegistryArgs]
      }
      const discoveredBase = discovered === undefined
        ? undefined
        : pathFor(targetPlatform ?? targetPlatformOfPath(discovered)).basename(discovered).toLowerCase()
      if (discoveredBase !== undefined && /^agy(?:$|[.-])/.test(discoveredBase)) {
        return [bin, "acp"]
      }
      const discoveredRegistryArgs = discoveredBase === undefined
        ? undefined
        : pinnedRegistryArgsForBasename(discoveredBase)
      if (discoveredRegistryArgs !== undefined) {
        return [bin, ...discoveredRegistryArgs]
      }
      return [bin]
    },
  },
  dialect: antigravityDialect,
  ...permissionModesFor(ANTIGRAVITY_PERMISSION_METADATA),
  defaultTier: "tier-1",
  harnessOwnedPolicy: true,
  modelFacet: true,
  thinkingFacet: true,
  effortOptionIds: DEFAULT_EFFORT_OPTION_IDS,
  effortVocabulary: ["fast", "low", "medium", "high", "xhigh", "max"],
  effortSelection: "strict-facet",
  subagentQuotaFailover: "gemini-4-hydrogen#xhigh",
  crossAccountLoadPatterns: [/gemini_home/i],
  mcpBridge: { toolMeta: { "antigravity/alwaysLoad": true } },
  observation: { tool: "antigravity-observation", metaKey: "antigravity", permissionPrefix: "antigravity-" },
  pluginSignIn: true,
  accountIsolation: {
    canonicalEnvVar: "GEMINI_API_KEY",
    envVars: ["GEMINI_API_KEY"],
    signInLabel: resolution.signInLabel ?? "agy acp --login",
    storeLabel: "account/GEMINI_HOME store",
    mountLayout: ANTIGRAVITY_AUTH_MOUNT,
    sharedKeychainPlatforms: ["darwin"],
    sharedKeychainSkipVariants: ["agy-par"],
    apiKeyBootstrapSettings: {
      relativePath: "antigravity-acp/settings.json",
      payload: { modelProvider: "gemini" },
    },
    interactiveOAuth: ANTIGRAVITY_INTERACTIVE_OAUTH,
  },
  signInAction: ANTIGRAVITY_SIGN_IN,
  signOutAction: ANTIGRAVITY_SIGN_OUT,
  copy: {
    signIn: "sign in with Antigravity",
    signOut: "sign out in /acp-harnesses (or OpenCode /connect)",
    install: "install the Antigravity CLI or set AGY_ACP_BIN",
    providerName: "Antigravity",
    modelName: "Antigravity delegate (foreign session default)",
    agentDescription:
      "Delegate a task to Antigravity: runs it in a native Antigravity ACP session (the foreign session's own default model) and streams the result back as this child session.",
  },
} satisfies BuiltinHarnessProfileDeclarationFor<
  "antigravity",
  "antigravity",
  "parameterizedModelPicker" | "defaultRank" | "defaultOutputLimit",
  "autoDownloadAllowed" | "pinnedArchives"
>
