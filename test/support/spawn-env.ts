import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

// MH-25 shared spawn-env harness: the dedicated fixture path, the capture
// readers and the ambient-env saver/restorer every spawn-boundary test
// file uses. One module owns them so a classifier or fixture change lands
// in one place (CS-REF-02 repair of the two-file verbatim copy).

// The dedicated MH-25 spawn-env fixture (`test/fixtures/spawn-env`): a
// spawned `bun` process appending one {"env": process.env} row to the
// capture file before answering the initialize handshake — the env the
// boundary actually produced, never a simulated map.
export const SPAWN_ENV_FIXTURE = fileURLToPath(new URL("../fixtures/spawn-env/env-capture.ts", import.meta.url))

// Read the last capture row the fixture appended — one row per spawned
// child, so a test spawning several children into one file reads the
// latest.
export const readCapturedEnv = (path: string): NodeJS.ProcessEnv => {
  const lines = readFileSync(path, "utf8").split("\n").filter((line) => line.trim() !== "")
  const last = JSON.parse(lines[lines.length - 1]!) as { env: NodeJS.ProcessEnv }
  return last.env
}

// Read a `KEY=value`-per-line env dump written by a spawned probe stub
// (`env > "$CAPTURE"`) — the doctor-probe arm's capture format.
export const readEnvDump = (path: string): Record<string, string> =>
  Object.fromEntries(
    readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => {
        const at = line.indexOf("=")
        return [line.slice(0, at), line.slice(at + 1)]
      }),
  )

const savedEnv = new Map<string, string | undefined>()

// Set or delete (`undefined`) an ambient env var, recording its first-seen
// original. Pair every file using this with `restoreSavedEnv` in its
// afterEach — set-vs-delete restore is correct either way.
export const setEnv = (key: string, value: string | undefined): void => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

// Restore every first-seen original in reverse order, then clear the
// registry for the next test.
export const restoreSavedEnv = (): void => {
  for (const [key, value] of [...savedEnv.entries()].reverse()) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
}
