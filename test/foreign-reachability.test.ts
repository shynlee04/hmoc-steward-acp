// NBR-10 (REQ-NBR-21, decision 117): foreign workspace-boundary attribution —
// the pure classifier contract over what a failed foreign tool observation
// reports. Confirmation rides the vendor dialect's pinned denial phrases;
// suspicion requires an out-of-workspace path the refusal itself names (or a
// genuine per-call failure reports when the text names none). MH-87 adds the
// explicit OS/launcher limb: `EPERM` and `operation not permitted` are a local
// sandbox or privacy denial, never evidence about the foreign workspace. A
// failed call's own locations/rawInput path is never evidence about the
// refused operation, and host-decided refusals never classify.
import { describe, expect, test } from "bun:test"
import { resolveCrossOsEnv } from "../src/cross-os-platform"
import { classifyForeignReachability } from "../src/foreign-reachability"
import type { ForeignReachability } from "../src/foreign-reachability"
import { antigravityDialect, devinDialect, standardDialect } from "../src/wire-dialect"

const ENV = resolveCrossOsEnv()
const CWD = "/workspace/proj"
const INSIDE = `${CWD}/src/file.ts`
const OUTSIDE = "/Users/dev/.agents/skills/ultra-subagent/SKILL.md"

// The witnessed Antigravity 1.4.0 localharness_external refusal (probe
// 2026-10-19): the denied path is named in the text; the allowed-roots
// listing legitimately names the session workspace plus foreign temp dirs.
const AGY_DENIAL = `Access to path "${OUTSIDE}" is denied. It is outside the allowed workspace directories: [${CWD} /var/folders/xx/T]`

describe("foreign-boundary", () => {
  test("the pinned Antigravity outside-workspace denial confirms through WireDialect", () => {
    expect(classifyForeignReachability({ env: ENV, text: AGY_DENIAL, cwd: CWD, denialText: antigravityDialect.denialText })).toBe("foreign-boundary")
  })

  test("the pinned outside-workspace block marker confirms through WireDialect", () => {
    expect(classifyForeignReachability({ env: ENV, text: "refused: BLOCK_REASON_OUTSIDE_WORKSPACE", cwd: CWD, denialText: antigravityDialect.denialText })).toBe("foreign-boundary")
  })

  test("confirmation rides the vendor phrase even when the named path is inside the workspace", () => {
    const denial = `Access to path "${INSIDE}" is denied. It is outside the allowed workspace directories: [${CWD}]`
    expect(classifyForeignReachability({ env: ENV, text: denial, cwd: CWD, denialText: antigravityDialect.denialText })).toBe("foreign-boundary")
  })

  test("a host-decided refusal never confirms — the bridge, not the foreign client, refused", () => {
    expect(classifyForeignReachability({ env: ENV, text: AGY_DENIAL, cwd: CWD, denialText: antigravityDialect.denialText, hostDecided: true })).toBe("unclassified")
  })
})

// MH-87 (REQ-HM-08): the launcher sandbox (Seatbelt, container) and the OS
// privacy/TCC boundary answer opens, process creation and PTY allocation with
// EPERM / "operation not permitted". That is a local OS denial, not the foreign
// client's workspace verdict — the named outside path in the same text is not
// evidence about the refused operation.
describe("os-permission", () => {
  const classify = (text: string, extra: { readonly path?: string } = {}): ForeignReachability =>
    classifyForeignReachability({ env: ENV, text, cwd: CWD, denialText: antigravityDialect.denialText, ...extra })

  test("an EPERM file open names the OS or launcher boundary, never workspace suspicion", () => {
    expect(classify(`EPERM: operation not permitted, open '${OUTSIDE}'`)).toBe("os-permission")
  })

  test("an EPERM fork and an EPERM exec are OS or launcher denials", () => {
    expect(classify("Error: spawn git EPERM")).toBe("os-permission")
    expect(classify("execve(/usr/bin/git) failed: operation not permitted")).toBe("os-permission")
    // The exec leg the launcher allowlist denies by process name.
    expect(classify("process creation denied for /usr/bin/git: operation not permitted")).toBe("os-permission")
  })

  test("an EPERM PTY allocation is an OS or launcher denial", () => {
    expect(classify("posix_openpt failed: operation not permitted (EPERM)")).toBe("os-permission")
  })

  test("the explicit OS marker wins over generic denial vocabulary and a named outside path", () => {
    expect(classify(`permission denied opening "${OUTSIDE}": operation not permitted`)).toBe("os-permission")
    expect(classify(`EACCES on ${OUTSIDE} — EPERM from the sandbox profile`)).toBe("os-permission")
  })

  test("generic permission denied and EACCES keep their suspicion path without the explicit marker", () => {
    expect(classify(`permission denied while reading "${OUTSIDE}"`)).toBe("suspected-boundary")
    expect(classify(`EACCES: cannot open ${OUTSIDE}`)).toBe("suspected-boundary")
  })

  test("a confirmed vendor denial still confirms ahead of the OS marker", () => {
    expect(classify(`${AGY_DENIAL} (EPERM)`)).toBe("foreign-boundary")
  })
})

describe("suspected-boundary", () => {
  test("unknown refusal text naming an out-of-workspace path suspects", () => {
    expect(classifyForeignReachability({ env: ENV, text: `permission denied reading "${OUTSIDE}"`, cwd: CWD, denialText: antigravityDialect.denialText })).toBe("suspected-boundary")
  })

  test("an unquoted out-of-workspace operand in the refusal text suspects", () => {
    expect(classifyForeignReachability({ env: ENV, text: `EACCES: cannot open ${OUTSIDE}`, cwd: CWD, denialText: antigravityDialect.denialText })).toBe("suspected-boundary")
  })

  test("a file: URI operand naming an out-of-workspace path suspects", () => {
    expect(classifyForeignReachability({ env: ENV, text: `permission refused for file://${OUTSIDE}`, cwd: CWD, denialText: antigravityDialect.denialText })).toBe("suspected-boundary")
  })

  test("a genuine per-call failure reporting an out-of-workspace path suspects when the text names none", () => {
    expect(classifyForeignReachability({ env: ENV, text: "operation failed", path: OUTSIDE, cwd: CWD, denialText: antigravityDialect.denialText })).toBe("suspected-boundary")
  })

  test("a per-call failure reporting an out-of-workspace path with no text suspects", () => {
    expect(classifyForeignReachability({ env: ENV, path: OUTSIDE, cwd: CWD, denialText: antigravityDialect.denialText })).toBe("suspected-boundary")
  })

  test("a path outside cwd but inside a decoded declared root is not suspected", () => {
    const root = "/workspace/extra"
    expect(classifyForeignReachability({ env: ENV, text: `failed on ${root}/data.bin`, path: `${root}/data.bin`, cwd: CWD, roots: [root], denialText: antigravityDialect.denialText })).toBe("unclassified")
  })
})

describe("unclassified", () => {
  test("ordinary not-found text never warns — even naming an out-of-workspace path", () => {
    expect(classifyForeignReachability({ env: ENV, text: `ENOENT: no such file or directory, open '${OUTSIDE}'`, cwd: CWD, denialText: antigravityDialect.denialText })).toBe("unclassified")
    expect(classifyForeignReachability({ env: ENV, text: `FileNotFoundError: ${OUTSIDE}`, cwd: CWD, denialText: antigravityDialect.denialText })).toBe("unclassified")
  })

  test("refusal text naming only in-workspace paths is unclassified — even when the failed call's own path is outside", () => {
    // The probe trap: the refusal attached to a pending call whose stored
    // locations/rawInput point at an unrelated operation — the call's own
    // path is never evidence once the text names a path.
    expect(classifyForeignReachability({ env: ENV, text: `cannot read "${INSIDE}": parse error`, path: OUTSIDE, cwd: CWD, denialText: antigravityDialect.denialText })).toBe("unclassified")
  })

  test("a hook refusal without the pinned workspace marker is not confirmation", () => {
    expect(classifyForeignReachability({ env: ENV, text: "operation refused (denied by pre-tool hook)", cwd: CWD, denialText: antigravityDialect.denialText })).toBe("unclassified")
  })

  test("a genuine per-call failure reporting an in-workspace path is unclassified", () => {
    expect(classifyForeignReachability({ env: ENV, text: "operation failed", path: INSIDE, cwd: CWD, denialText: antigravityDialect.denialText })).toBe("unclassified")
  })

  test("no text and no path is unclassified", () => {
    expect(classifyForeignReachability({ env: ENV, cwd: CWD, denialText: antigravityDialect.denialText })).toBe("unclassified")
  })

  test("an unprobed dialect cannot confirm — but the named outside path still suspects", () => {
    expect(devinDialect.denialText?.(AGY_DENIAL)).toBeUndefined()
    expect(classifyForeignReachability({ env: ENV, text: AGY_DENIAL, cwd: CWD, denialText: devinDialect.denialText })).toBe("suspected-boundary")
  })

  test("a dialect without a denial hook leaves the named-path evidence to decide", () => {
    expect(standardDialect.denialText).toBeUndefined()
    expect(classifyForeignReachability({ env: ENV, text: `cannot open ${INSIDE}`, cwd: CWD })).toBe("unclassified")
  })
})
