import {
  validatePinnedRegistrySnapshot,
  type PinnedRegistryAgentSnapshot,
} from "../../core/index"
import {
  isWindowsPlatform,
  resolveCrossOsEnv,
  resolveManagedArtifactDir,
  resolveOsDirs,
  type ArtifactMember,
} from "../../cross-os-platform"
import { PLUGIN_ID } from "../../process-ownership"
import { ANTIGRAVITY_DETECT } from "./detect.mjs"

export const ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT: PinnedRegistryAgentSnapshot =
  validatePinnedRegistrySnapshot({
    registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
    agentId: "antigravity-acp",
    version: "1.6.2",
    targets: {
      "darwin-aarch64": {
        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/darwin-arm/cli_mac_arm64.tar.gz",
        cmdRelPath: "./antigravity",
        args: ["acp", "--process-per-session"],
        sha256: "4efcdc73c64d8b4021f0eab2b448da902fad8d7398c632fc32de66964e82e59a",
      },
      "darwin-x86_64": {
        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/darwin-x64/cli_mac_x64.tar.gz",
        cmdRelPath: "./antigravity",
        args: ["acp", "--process-per-session"],
        sha256: "a721cb3281d1e503a5e176f2ad6747f163e4a9c89b2293fcc5b2105f1967c2e3",
      },
      "linux-x86_64": {
        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/linux-x64/cli_linux_x64.tar.gz",
        cmdRelPath: "./antigravity",
        args: ["acp", "--process-per-session"],
        sha256: "5d27b2b25f8a142815bf412d9a0bbde5e0cba4839f04616e6032f142b190736a",
      },
      "linux-aarch64": {
        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/linux-arm/cli_linux_arm64.tar.gz",
        cmdRelPath: "./antigravity",
        args: ["acp", "--process-per-session"],
        sha256: "857296f25ea145a2f435690a67bb9b5ffabcf1d6d9841be3d03a3a0cd0b25a69",
      },
      "windows-x86_64": {
        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/windows-x64/cli_windows_x64.exe",
        cmdRelPath: "./cli_windows_x64.exe",
        args: ["acp", "--process-per-session"],
        sha256: "3f01a04dff7563f0d88090016de55a3efcbc30fce91b129b0e74565474eb1054",
      },
      "windows-aarch64": {
        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/windows-arm/cli_windows_arm64.exe",
        cmdRelPath: "./cli_windows_arm64.exe",
        args: ["acp", "--process-per-session"],
        sha256: "ca742caff430143c711c7d8742351ec5a40683a6160f6b9649d47fb36ccc8e3e",
      },
    },
  })

export const ANTIGRAVITY_REGISTRY = {
  version: "1.4.3",
  witness: "8770ebd64bc41c175e5eeca90270ca9fa2dc14c0",
  registryTag: "v2026.10.24-8770ebd",
  platforms: {
    "darwin-aarch64": {
      cmd: "./agy_acp_server.par",
      args: [],
      archive: "https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.4.3-darwin-arm64.zip",
      sha256: "c57db0a9b8b712daa9c3c17cdb990a61842ea569f279e8bd79d7aa85a303b20b",
      members: [
        { name: "agy_acp_server.par", sha256: "1251927db3e21f3d693fd042d6890d82f65eb00587e97f1f3d8f0d798e7f0954" },
        { name: "localharness_external", sha256: "9e8fdc6e20a3262ca0a771850ca4a8414ca839a642cc964ec5c547cc2c33c200" },
      ],
    },
    "darwin-x86_64": {
      cmd: "./agy_acp_server.par",
      args: [],
      archive: "https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.4.3-darwin-x86_64.zip",
      sha256: "9392dbbdad7f0663dbfb5a0bf641297b0cf80d2ee9cd2d49a616bbbc7378731d",
      members: [
        { name: "agy_acp_server.par", sha256: "d51eea5bdb2c5fa2ca37c21bafcbba1eb89fb6b287489b0c2795c64f3b96ee33" },
        { name: "localharness_external", sha256: "0c000ad3f4c1ded5fc72b23a8c5816205a09e6d8f0957c9ea548221273e0efd9" },
      ],
    },
    "linux-x86_64": {
      version: "1.5.2",
      cmd: "./agy_acp_server.par",
      args: ["--uid="],
      archive: "https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-1.5.2-linux-x86_64.zip",
      sha256: "99dd8612450805011619d7b8447ce374c289e00549d8557f36790e1dd6256852",
      verificationLevel: "archive" as const,
    },
    "linux-aarch64": {
      version: "1.5.2",
      cmd: "./agy_acp_server.par",
      args: ["--uid="],
      archive: "https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-1.5.2-linux-arm64.zip",
      sha256: "e729e05ef54ef0763e48900032466b47fa7c9939cde257f93ba49410ab577acb",
      verificationLevel: "archive" as const,
    },
    "windows-x86_64": {
      cmd: "./agy_acp_server.exe",
      args: [],
      archive: "https://dl.google.com/agy-extensions/releases/windows/agy-acp-server-1.4.3-windows-x86_64.zip",
      sha256: "54c2e16378d9a4952e1da70e355f3c33c4f284308d6de48ab3e6e34a127bd325",
      members: [
        { name: "agy_acp_server.exe", sha256: "012c6ec50e11e4d452b43e3b68fbbe2e8c88af8b11d0766e4d2d8e75b447d8e2" },
        { name: "localharness_external.exe", sha256: "4d10117211a26059be464eb427eb69bc948b4363a82729059560a705e11d6932" },
      ],
    },
    "windows-aarch64": {
      cmd: "./agy_acp_server.exe",
      args: [],
      archive: "https://dl.google.com/agy-extensions/releases/windows/agy-acp-server-1.4.3-windows-arm64.zip",
      sha256: "fcd46431ad33d3b510ce0b98fe7b43d095bd8b3f1c363ee2d57faa7ee981c7bb",
      members: [
        { name: "agy_acp_server.exe", sha256: "4757a4459044010bfdd4748fac463ad4185369a4d3bd60757492c610406adf6c" },
        { name: "localharness_external.exe", sha256: "3d18dc3b5235f35df07bc5847cbc6238bf1b28901f6129947b9f86094aad8386" },
      ],
    },
  },
} as const

export type AntigravityPlatform = keyof (typeof ANTIGRAVITY_REGISTRY)["platforms"]

export interface AntigravityPlatformRow {
  readonly version?: string
  readonly cmd: string
  readonly args: readonly string[]
  readonly archive: string
  readonly sha256?: string
  readonly members?: readonly ArtifactMember[]
  readonly verificationLevel?: "archive" | "archive-and-members"
}

const platformKey = (platform: string, architecture: string): AntigravityPlatform | undefined => {
  const os = platform === "darwin" || platform === "linux" ? platform : platform === "win32" ? "windows" : undefined
  const arch = architecture === "arm64" ? "aarch64" : architecture === "x64" ? "x86_64" : undefined
  return os === undefined || arch === undefined ? undefined : `${os}-${arch}`
}

export const antigravityPlatform = (
  platform?: string,
  architecture?: string,
): AntigravityPlatformRow | undefined => {
  const ctx = resolveCrossOsEnv({ platform, arch: architecture })
  const key = platformKey(ctx.platform, ctx.arch)
  return key === undefined ? undefined : ANTIGRAVITY_REGISTRY.platforms[key]
}

export const antigravityManagedRoot = (
  env: NodeJS.ProcessEnv = process.env,
  platform?: string,
  homedir?: string,
  architecture?: string,
): string => {
  const ctx = resolveCrossOsEnv({ platform, arch: architecture, env, homedir })
  const version = antigravityPlatform(ctx.platform, ctx.arch)?.version ?? ANTIGRAVITY_REGISTRY.version
  return resolveManagedArtifactDir(
    resolveOsDirs(ctx).data,
    PLUGIN_ID,
    ANTIGRAVITY_DETECT.managedArtifactDir ?? "antigravity-acp",
    version,
    ctx.platform,
  )
}

export const resolveAntigravityBinaryName = (platform: string): string =>
  isWindowsPlatform(platform)
    ? (ANTIGRAVITY_DETECT.managedBinaryNames?.win32 ?? "agy_acp_server.exe")
    : (ANTIGRAVITY_DETECT.managedBinaryNames?.darwin ?? "agy_acp_server.par")

export const resolveAntigravityCompanionName = (platform: string): string =>
  isWindowsPlatform(platform) ? "localharness_external.exe" : "localharness_external"
