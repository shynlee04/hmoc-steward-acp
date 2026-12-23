// Test-process data-root isolation. `resolveOsDirs().data` answers
// `$XDG_DATA_HOME/opencode`, so ambient stores — the sharedProcessOwnership
// singleton's owned-processes records, diagnostics, checkpoints — would
// otherwise land in the operator's real ~/.local/share. A pre-set
// XDG_DATA_HOME is respected (explicit operator choice, e.g. CI scratch);
// otherwise a fresh per-process temp root is minted.
//
// bun's test runner exits without an "exit" event, so residue is reaped by
// the next run instead: a minted root carries its owner pid in the dirname
// and only dead owners are swept, keeping parallel `bun test` invocations'
// live roots intact. The on("exit") hook still covers direct `--preload`
// executions where the event does fire.
import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const PREFIX = "hmoc-test-data-"
const OWNER = new RegExp(`^${PREFIX}(\\d+)-`)
const storeSubdirs = (root: string) => [
  join(root, "opencode", "hmoc-steward-acp", "owned-processes"),
  join(root, "opencode", "hivemind-steward-oc-devin", "owned-processes"),
]

const removeRoot = (root: string) => {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    // The mh46 lane chmods its store read-only mid-test; restore before
    // one retry, then leave residue for the OS tmpdir sweep.
    for (const dir of storeSubdirs(root)) {
      try { chmodSync(dir, 0o755) } catch { }
    }
    try {
      rmSync(root, { recursive: true, force: true })
    } catch { }
  }
}

for (const entry of readdirSync(tmpdir())) {
  const pid = Number(OWNER.exec(entry)?.[1])
  if (!Number.isSafeInteger(pid) || pid === process.pid) continue
  try {
    process.kill(pid, 0)
  } catch {
    removeRoot(join(tmpdir(), entry))
  }
}

if (process.env.XDG_DATA_HOME === undefined) {
  const root = mkdtempSync(join(tmpdir(), `${PREFIX}${process.pid}-`))
  process.env.XDG_DATA_HOME = root
  process.on("exit", () => removeRoot(root))
}
