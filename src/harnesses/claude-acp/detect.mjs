const CLAUDE_ACP_VERSION = "0.118.1"

export const CLAUDE_ACP_DETECT = Object.freeze({
  harnessId: "claude-acp",
  resolution: Object.freeze({
    envOverride: "CLAUDE_ACP_BIN",
    envOverrideAliases: Object.freeze(["CLAUDE_CODE_ACP"]),
    precedence: "env-first",
    optionBin: "claude_bin",
    defaultCommand: "claude-agent-acp",
    acpSubcommand: Object.freeze([]),
    installPackage: "@agentclientprotocol/claude-agent-acp",
    signInLabel: "claude auth login",
    fallbackCommands: Object.freeze(["npx"]),
    configAliases: Object.freeze(["claude"]),
    homeFallback: Object.freeze([
      Object.freeze({ base: "home", relPath: ".local/bin/claude-agent-acp", extensions: Object.freeze([".exe", ".cmd"]) }),
    ]),
    managedInstall: false,
  }),
  acp: Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  cli: Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  declared: CLAUDE_ACP_VERSION,
  tested: null,
  byTarget: Object.freeze({}),
})
