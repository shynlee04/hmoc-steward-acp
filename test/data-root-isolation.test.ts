// The suite must never write into the operator's real global data dir —
// test/support/isolated-data-root.ts (bunfig [test].preload) points
// XDG_DATA_HOME at a per-process root before any module mints the
// sharedProcessOwnership singleton. These pins fail loudly if the ambient
// resolution ever escapes back to ~/.local/share.
import { expect, test } from "bun:test"
import { homedir } from "node:os"
import { join } from "node:path"
import { resolveCrossOsEnv, resolveOsDirs } from "../src/cross-os-platform"
import { PLUGIN_ID, sharedProcessOwnership } from "../src/process-ownership"

test("the ambient data root is isolated from the operator's real ~/.local/share", () => {
  const xdg = process.env.XDG_DATA_HOME
  expect(xdg).toBeTruthy()
  expect(xdg).not.toBe(join(homedir(), ".local/share"))
  expect(resolveOsDirs(resolveCrossOsEnv()).data).toBe(join(xdg!, "opencode"))
  expect(sharedProcessOwnership().storeDir).toBe(
    join(xdg!, "opencode", PLUGIN_ID, "owned-processes"),
  )
})
