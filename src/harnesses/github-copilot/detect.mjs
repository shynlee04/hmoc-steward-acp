const COPILOT_CLI_VERSION = "1.0.129"
const COPILOT_LS_VERSION = "1.582.0"

export const GITHUB_COPILOT_DETECT = Object.freeze({
  harnessId: "github-copilot",
  resolution: Object.freeze({
    envOverride: "COPILOT_ACP_BIN",
    precedence: "env-first",
    optionBin: "copilot_bin",
    defaultCommand: "copilot",
    acpSubcommand: Object.freeze(["--acp"]),
    installPackage: "@github/copilot",
    variantCommand: "copilot-language-server",
    variantInstallPackage: "@github/copilot-language-server",
    variantInstallVersion: COPILOT_LS_VERSION,
    defaultRuntimeVariant: "cli",
    signInLabel: "copilot login",
    fallbackCommands: Object.freeze(["npx"]),
    homeFallback: Object.freeze([
      Object.freeze({ base: "home", relPath: ".local/bin/copilot", extensions: Object.freeze([".exe", ".cmd"]) }),
      Object.freeze({ base: "home", relPath: ".local/bin/copilot-language-server", extensions: Object.freeze([".exe", ".cmd"]) }),
    ]),
    managedInstall: false,
  }),
  acp: Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  cli: Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  declared: COPILOT_CLI_VERSION,
  tested: null,
  byTarget: Object.freeze({}),
})
