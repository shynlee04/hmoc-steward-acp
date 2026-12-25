const CURSOR_ACP_VERSION = "2026.12.10"

export const CURSOR_DETECT = Object.freeze({
  harnessId: "cursor",
  resolution: Object.freeze({
    envOverride: "CURSOR_AGENT_BIN",
    envOverrideAliases: Object.freeze(["GROK_AGENT_BIN"]),
    precedence: "env-first",
    optionBin: "cursor_bin",
    defaultCommand: "cursor-agent",
    acpSubcommand: Object.freeze(["acp"]),
    signInLabel: "grok login / cursor-agent login",
    commands: Object.freeze(["cursor-agent", "agent", "grok"]),
    configAliases: Object.freeze(["grok-build", "grok"]),
    homeFallback: Object.freeze([
      Object.freeze({ base: "home", relPath: ".local/bin/cursor-agent", extensions: Object.freeze([".exe", ".cmd"]) }),
      Object.freeze({ base: "home", relPath: ".grok/bin/agent-host", extensions: Object.freeze([".exe", ".cmd"]) }),
      Object.freeze({ base: "home", relPath: ".local/bin/grok", extensions: Object.freeze([".exe", ".cmd"]) }),
    ]),
    managedInstall: false,
  }),
  acp: Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  cli: Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  declared: CURSOR_ACP_VERSION,
  tested: null,
  byTarget: Object.freeze({}),
})
