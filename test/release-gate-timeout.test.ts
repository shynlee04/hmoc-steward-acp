// REL-11: scripts/release-gate.ts runCmd applies a bounded timeout on every
// spawned command so a hung synchronous child fails as a surfaced TIMEOUT
// diagnostic instead of wedging the release gate (spawnSync blocks the event
// loop, so no outer test timeout could preempt the old code).
//
// The hang is a REAL spawned process (`bun -e` sleeping 8s) driven through the
// real exported runCmd seam — no mocks, no faked timers.

import { describe, expect, test } from "bun:test"
import { basename } from "node:path"
import {
  CMD_TIMEOUT_DEFAULT_MS,
  CMD_TIMEOUT_LONG_MS,
  CMD_TIMEOUT_PROBE_MS,
  CMD_TIMEOUT_SUITE_MS,
  MEASURED_SUITE_MS,
  runCmd,
} from "../scripts/release-gate"

const HANG_BUDGET_MS = 250
const HANG_CHILD_MS = 8_000
// The child would otherwise run 8s; the fix must surface the diagnostic well
// inside that window. 4s gives loaded machines headroom while still proving
// the call was preempted rather than allowed to run to natural exit.
const PREEMPTION_CEILING_MS = 4_000
// Local per-test budget (REL-10 owns the shared test/support budget file).
// Covers the ~8s wedged RED reproduction plus runner overhead.
const TEST_TIMEOUT_MS = 15_000

describe("REL-11: release-gate runCmd bounded subprocess timeout", () => {
  test("hung-child-fails-as-timeout-diagnostic: a real child outliving its budget returns a non-zero result carrying 'timed out after <N>ms' naming the command", () => {
    const started = Date.now()
    const res = runCmd(
      process.execPath,
      ["-e", `await new Promise((r) => setTimeout(r, ${HANG_CHILD_MS}))`],
      process.cwd(),
      undefined,
      HANG_BUDGET_MS
    )
    const elapsed = Date.now() - started

    expect(elapsed).toBeLessThan(PREEMPTION_CEILING_MS)
    expect(res.status).not.toBe(0)
    expect(res.stderr).toContain("release-gate:")
    expect(res.stderr).toContain(`timed out after ${HANG_BUDGET_MS}ms`)
    expect(res.stderr).toContain(basename(process.execPath))
  }, TEST_TIMEOUT_MS)

  test("normal-commands-unaffected: a fast command still returns status/stdout/stderr untouched and a failing command keeps its real exit code", () => {
    const ok = runCmd(process.execPath, ["-e", "console.log('ok')"], process.cwd())
    expect(ok.status).toBe(0)
    expect(ok.stdout.trim()).toBe("ok")
    expect(ok.stderr).not.toMatch(/timed out/)

    const failing = runCmd(
      process.execPath,
      ["-e", "console.error('boom'); process.exit(3)"],
      process.cwd()
    )
    expect(failing.status).toBe(3)
    expect(failing.stderr).toContain("boom")
    expect(failing.stderr).not.toMatch(/timed out/)
  }, TEST_TIMEOUT_MS)

  test("budget-classes-are-bounded-and-ordered: probe < default < long < suite, all positive finite integers", () => {
    for (const budget of [
      CMD_TIMEOUT_PROBE_MS,
      CMD_TIMEOUT_DEFAULT_MS,
      CMD_TIMEOUT_LONG_MS,
      CMD_TIMEOUT_SUITE_MS,
    ]) {
      expect(Number.isInteger(budget)).toBe(true)
      expect(budget).toBeGreaterThan(0)
    }
    expect(CMD_TIMEOUT_PROBE_MS).toBeLessThan(CMD_TIMEOUT_DEFAULT_MS)
    expect(CMD_TIMEOUT_DEFAULT_MS).toBeLessThan(CMD_TIMEOUT_LONG_MS)
    expect(CMD_TIMEOUT_LONG_MS).toBeLessThan(CMD_TIMEOUT_SUITE_MS)
  }, TEST_TIMEOUT_MS)

  // REL-23: the suite budget failed the gate on a GREEN suite because it
  // shared the 600s LONG budget while the suite's measured duration was
  // 660,910 ms. The bound must stay (REL-11) but its size must clear the
  // recorded measurement with real headroom, or the gate again fails on a
  // passing suite with a timeout instead of a test failure.
  test("suite-budget-clears-the-measured-suite-duration: the recorded measurement is real and the budget leaves at least 2x headroom", () => {
    expect(Number.isInteger(MEASURED_SUITE_MS)).toBe(true)
    expect(MEASURED_SUITE_MS).toBeGreaterThan(0)
    expect(CMD_TIMEOUT_SUITE_MS).toBeGreaterThanOrEqual(2 * MEASURED_SUITE_MS)
  }, TEST_TIMEOUT_MS)
})
