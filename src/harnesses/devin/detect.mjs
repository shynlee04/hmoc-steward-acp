export const DEVIN_DETECT = Object.freeze({
  harnessId: "devin",
  resolution: Object.freeze({
    envOverride: "DEVIN_BIN",
    precedence: "configured-first",
    optionBin: "devin_bin",
    defaultCommand: "devin",
    acpSubcommand: Object.freeze(["acp"]),
    signInLabel: "devin auth login",
    homeFallback: Object.freeze([
      Object.freeze({ base: "home", relPath: ".local/bin/devin", extensions: Object.freeze([".exe", ".cmd"]) }),
      Object.freeze({ base: "localAppData", relPath: "devin/cli/bin/devin.exe" }),
      Object.freeze({ base: "localAppData", relPath: "Microsoft/WindowsApps/devin.exe" }),
    ]),
    managedInstall: false,
  }),
  acp: Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  cli: Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  declared: null,
  tested: null,
  byTarget: Object.freeze({}),
})
