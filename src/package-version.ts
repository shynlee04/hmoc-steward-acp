import pkg from "../package.json"

export const PACKAGE_NAME = "hmoc-steward-acp"

export const PACKAGE_VERSION: string =
  typeof pkg.version === "string" && pkg.version.trim() !== "" ? pkg.version.trim() : "0.0.0"
