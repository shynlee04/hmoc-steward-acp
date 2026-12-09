import { chmodSync, mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { isHostPlatformFs } from "../src/cross-os-platform"
import { antigravityProfile } from "../src/harness-antigravity"
import { devinProfile } from "../src/harness-profile"
import { startSessionMcpBridge } from "../src/opencode/mcp-bridge/server"
import { createNativeFsMediator, defaultFsIo, type NativeFsAssertInput } from "../src/opencode/native-fs"
import { createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import type { HostPermissionAskInput } from "../src/opencode/host-permission"
import { fsAssertFor } from "../src/opencode/runtime/permissions-fs"
import { ProviderRuntime } from "../src/opencode/runtime/state"
import { createWorkspaceGuard } from "../src/opencode/workspace-guard"
import type { WorkspaceGuardIo } from "../src/opencode/workspace-guard"
import { verifiedChildParentage } from "./support/parentage"

const missing = (): Error => Object.assign(new Error("missing"), { code: "ENOENT" })

const targets = [
  {
    platform: "darwin",
    root: "/repo",
    inside: "/repo/src/a.ts",
    missing: "/repo/new/a.ts",
    outside: "/repo-two/a.ts",
    link: "/repo/link/secret.txt",
    linkTarget: "/outside",
    uri: "file:///repo/src/a.ts",
  },
  {
    platform: "win32",
    root: "C:\\Repo",
    inside: "C:\\Repo\\src\\a.ts",
    missing: "C:\\Repo\\new\\a.ts",
    outside: "D:\\Repo\\a.ts",
    link: "C:\\Repo\\link\\secret.txt",
    linkTarget: "D:\\outside",
    uri: "file:///C:/Repo/src/a.ts",
  },
] as const

const identityIo = (): WorkspaceGuardIo => ({
  realpath: async (path) => path,
  lstat: async () => ({ isSymbolicLink: () => false }),
  readlink: async () => "",
})

for (const target of targets) {
  describe(`workspace guard — ${target.platform}`, () => {
    test("allows contained reads and edits, including file URIs", async () => {
      const guard = createWorkspaceGuard({ cwd: target.root, platform: target.platform, io: identityIo() })
      expect(await guard.authorize({ sessionId: "s1", action: "read", resources: [target.inside] })).toEqual({ kind: "allow" })
      expect(await guard.authorize({ sessionId: "s1", action: "edit", resources: [target.uri] })).toEqual({ kind: "allow" })
    })

    test("refuses sibling prefixes, other drives, relative paths, and empty resources", async () => {
      const guard = createWorkspaceGuard({ cwd: target.root, platform: target.platform, io: identityIo() })
      for (const resources of [[target.outside], ["relative/a.ts"], []]) {
        expect(await guard.authorize({ sessionId: "s1", action: "edit", resources })).toMatchObject({
          kind: "deny",
          attribution: "workspace",
        })
      }
    })

    test("allows a missing edit only when its existing canonical ancestry stays inside", async () => {
      const io: WorkspaceGuardIo = {
        realpath: async (path) => {
          if (path === target.missing || path === target.root + (target.platform === "win32" ? "\\new" : "/new")) throw missing()
          return path
        },
        lstat: async (path) => {
          if (path === target.missing || path === target.root + (target.platform === "win32" ? "\\new" : "/new")) throw missing()
          return { isSymbolicLink: () => false }
        },
        readlink: async () => "",
      }
      const guard = createWorkspaceGuard({ cwd: target.root, platform: target.platform, io })
      expect(await guard.authorize({ sessionId: "s1", action: "edit", resources: [target.missing] })).toEqual({ kind: "allow" })
      expect(await guard.authorize({ sessionId: "s1", action: "read", resources: [target.missing] })).toMatchObject({ kind: "deny" })
    })

    test("refuses a symlink whose canonical target escapes the workspace", async () => {
      const link = target.platform === "win32" ? "C:\\Repo\\link" : "/repo/link"
      const io: WorkspaceGuardIo = {
        realpath: async (path) => {
          if (path.startsWith(link)) throw missing()
          return path
        },
        lstat: async (path) => {
          if (path === link) return { isSymbolicLink: () => true }
          if (path.startsWith(link)) throw missing()
          return { isSymbolicLink: () => false }
        },
        readlink: async (path) => {
          if (path !== link) throw missing()
          return target.linkTarget
        },
      }
      const guard = createWorkspaceGuard({ cwd: target.root, platform: target.platform, io })
      expect(await guard.authorize({ sessionId: "s1", action: "read", resources: [target.link] })).toMatchObject({
        kind: "deny",
        attribution: "workspace",
      })
    })

    test("refuses shell effects until independent command containment is wired", async () => {
      const guard = createWorkspaceGuard({ cwd: target.root, platform: target.platform, io: identityIo() })
      expect(await guard.authorize({ sessionId: "s1", action: "shell", resources: ["pwd"] })).toMatchObject({
        kind: "deny",
        attribution: "workspace",
      })
    })
  })
}

describe("client-fs pre-slash save representability (Item #2)", () => {
  test("darwin client-fs omits save on backslash and wildcard paths without rawResources on assert input while win32 keeps valid save", async () => {
    const darwinAsserts: NativeFsAssertInput[] = []
    const darwinMediator = createNativeFsMediator({
      platform: "darwin",
      resolveLiveTurn: () => ({ nativeSessionID: "ses_child", agent: "coder", cwd: "/workspace", turnId: 1 }),
      assertPermission: async (input) => {
        darwinAsserts.push(input)
      },
      io: {
        readFile: async () => "ok",
        writeFile: async () => {},
        realpath: async (p) => p,
        lstat: async () => ({ isSymbolicLink: () => false }),
        readlink: async () => "",
      },
    })
    await darwinMediator.onReadTextFile({ sessionId: "for_1", path: "/workspace/a\\b.ts" })
    await darwinMediator.onReadTextFile({ sessionId: "for_1", path: "/outside/dir\\sub/file.txt" })
    await darwinMediator.onReadTextFile({ sessionId: "for_1", path: "/tmp/*/secret.txt" })
    expect(darwinAsserts.length).toBeGreaterThanOrEqual(5)
    for (const entry of darwinAsserts) {
      expect(entry.save).toBeUndefined()
      expect("rawResources" in entry).toBe(false)
    }

    const winAsserts: NativeFsAssertInput[] = []
    const winMediator = createNativeFsMediator({
      platform: "win32",
      resolveLiveTurn: () => ({ nativeSessionID: "ses_child", agent: "coder", cwd: "C:\\workspace", turnId: 1 }),
      assertPermission: async (input) => {
        winAsserts.push(input)
      },
      io: {
        readFile: async () => "ok",
        writeFile: async () => {},
        realpath: async (p) => p,
        lstat: async () => ({ isSymbolicLink: () => false }),
        readlink: async () => "",
      },
    })
    await winMediator.onReadTextFile({ sessionId: "for_1", path: "C:\\outside\\dir\\file.txt" })
    expect(winAsserts.map((a) => [a.action, a.save])).toEqual([
      ["external_directory", ["C:/outside/dir/*"]],
      ["read", ["C:/outside/dir/file.txt"]],
    ])
    for (const entry of winAsserts) {
      expect("rawResources" in entry).toBe(false)
    }
  })

  test("fsAssertFor respects omitted save on /tmp/*/secret.txt external_directory and backslash paths", async () => {
    const asked: HostPermissionAskInput[] = []
    const storage = new Map<string, unknown>()
    const runtime = new ProviderRuntime({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: "/workspace",
      storage: {
        get: async (k) => storage.get(k),
        set: async (k, v) => { storage.set(k, v) },
        remove: async (k) => { storage.delete(k) },
      },
      spawnEngine: async () => { throw new Error("unused") },
      permissionBridge: {
        ask: async (input) => {
          asked.push(input)
          return { kind: "decided", id: input.id, effect: "allow" }
        },
        reject: async () => {},
        observeAsked: () => {},
        observeReplied: () => {},
        observeEvaluate: () => {},
        hasPending: () => false,
        reconcile: async () => {},
      },
    })
    runtime.activeForeignTurns.set("for_1", {
      nativeSessionID: "ses_child",
      agent: "coder",
      cwd: "/workspace",
      turnId: 1,
    })
    const mediator = createNativeFsMediator({
      platform: "darwin",
      resolveLiveTurn: (id) => runtime.activeForeignTurns.get(id),
      assertPermission: fsAssertFor(runtime, "read"),
      io: {
        readFile: async () => "secret-body",
        writeFile: async () => {},
        realpath: async (p) => p,
        lstat: async () => ({ isSymbolicLink: () => false }),
        readlink: async () => "",
      },
    })

    await mediator.onReadTextFile({ sessionId: "for_1", path: "/tmp/*/secret.txt" })
    await mediator.onReadTextFile({ sessionId: "for_1", path: "/workspace/a\\b.ts" })
    await mediator.onReadTextFile({ sessionId: "for_1", path: "/outside/ok/file.txt" })

    const wildcardExt = asked.find((a) => a.action === "external_directory" && a.resources[0] === "/tmp/*/*")
    const wildcardRead = asked.find((a) => a.action === "read" && a.resources[0] === "/tmp/*/secret.txt")
    const backslashRead = asked.find((a) => a.action === "read" && a.resources[0] === "a/b.ts")
    const okExt = asked.find((a) => a.action === "external_directory" && a.resources[0] === "/outside/ok/*")
    const okRead = asked.find((a) => a.action === "read" && a.resources[0] === "/outside/ok/file.txt")
    expect(wildcardExt?.save).toBeUndefined()
    expect(wildcardRead?.save).toBeUndefined()
    expect(backslashRead?.save).toBeUndefined()
    expect(okExt?.save).toEqual(["/outside/ok/*"])
    expect(okRead?.save).toEqual(["/outside/ok/file.txt"])
  })

  test("ACP-V2-10: workspace guard allows ~/.opencode/plan/* edits only while plan write is armed and blocks symlink escapes", async () => {
    const planFile = "/home/tester/.opencode/plan/my-plan.md"
    const symlinkPlanFile = "/home/tester/.opencode/plan/escape.md"
    const guard = createWorkspaceGuard({
      cwd: "/repo",
      platform: "darwin",
      homedir: "/home/tester",
      io: {
        realpath: async (p) => (p === symlinkPlanFile ? "/outside/secret.md" : p),
        lstat: async (p) => ({ isSymbolicLink: () => p === symlinkPlanFile }),
        readlink: async (p) => (p === symlinkPlanFile ? "/outside/secret.md" : ""),
      },
    })

    // Denied by default (not in plan mode)
    expect(await guard.authorize({ sessionId: "s_plan", action: "edit", resources: [planFile] })).toMatchObject({
      kind: "deny",
      attribution: "workspace",
    })

    // Arm for s_plan: plan edit allowed, external non-plan path still denied, other session still denied
    guard.setPlanWriteAllowed?.("s_plan", true)
    expect(await guard.authorize({ sessionId: "s_plan", action: "edit", resources: [planFile] })).toEqual({ kind: "allow" })
    expect(await guard.authorize({ sessionId: "s_plan", action: "edit", resources: ["/etc/passwd"] })).toMatchObject({
      kind: "deny",
      attribution: "workspace",
    })
    expect(await guard.authorize({ sessionId: "s_other", action: "edit", resources: [planFile] })).toMatchObject({
      kind: "deny",
      attribution: "workspace",
    })
    // Symlink inside ~/.opencode/plan pointing outside is strictly denied
    expect(await guard.authorize({ sessionId: "s_plan", action: "edit", resources: [symlinkPlanFile] })).toMatchObject({
      kind: "deny",
      attribution: "workspace",
    })

    // Disarming revokes ~/.opencode/plan/* edits immediately
    guard.setPlanWriteAllowed?.("s_plan", false)
    expect(await guard.authorize({ sessionId: "s_plan", action: "edit", resources: [planFile] })).toMatchObject({
      kind: "deny",
      attribution: "workspace",
    })
  })
})

describe("workspace guard — fail-closed darwin case folding", () => {
  test("contains folds case only on win32", () => {
    const darwin = createWorkspaceGuard({ cwd: "/Volumes/CS/app", platform: "darwin", io: identityIo() })
    expect(darwin.contains("/Volumes/CS/app", "/Volumes/CS/app/src/a.ts")).toBe(true)
    expect(darwin.contains("/Volumes/CS/app", "/Volumes/CS/APP/secret.env")).toBe(false)

    const win = createWorkspaceGuard({ cwd: "C:\\Repo\\App", platform: "win32", io: identityIo() })
    expect(win.contains("C:\\Repo\\App", "c:\\repo\\app\\src\\a.ts")).toBe(true)
  })

  test("refuses a case-variant path on a case-sensitive darwin volume", async () => {
    const guard = createWorkspaceGuard({
      cwd: "/Volumes/CS/app",
      platform: "darwin",
      io: {
        realpath: async (p) => p,
        lstat: async () => ({ isSymbolicLink: () => false }),
        readlink: async () => "",
      },
    })
    expect(await guard.authorize({ sessionId: "s1", action: "read", resources: ["/Volumes/CS/APP/secret.env"] })).toMatchObject({
      kind: "deny",
      attribution: "workspace",
    })
    expect(await guard.authorize({ sessionId: "s1", action: "edit", resources: ["/Volumes/CS/app/src/a.ts"] })).toEqual({ kind: "allow" })
  })

  test("accepts canonical paths already inside a symlinked workspace root", async () => {
    const logicalRoot = "/var/folders/t/repo"
    const canonicalRoot = "/private/var/folders/t/repo"
    const guard = createWorkspaceGuard({
      cwd: logicalRoot,
      platform: "darwin",
      io: {
        realpath: async (p) => (p === logicalRoot ? canonicalRoot : p),
        lstat: async () => ({ isSymbolicLink: () => false }),
        readlink: async () => "",
      },
    })
    expect(await guard.authorize({ sessionId: "s1", action: "edit", resources: [`${canonicalRoot}/src/a.ts`] })).toEqual({ kind: "allow" })
    expect(await guard.authorize({ sessionId: "s1", action: "read", resources: [`${canonicalRoot}/src/a.ts`] })).toEqual({ kind: "allow" })
    expect(await guard.authorize({ sessionId: "s1", action: "edit", resources: [`${canonicalRoot}-evil/a.ts`] })).toMatchObject({
      kind: "deny",
      attribution: "workspace",
    })
  })
})

describe("FS containment hardening, MCP bridge validation, and OAuth stream/quoting", () => {
  test("handles uppercase FILE:// URIs, rejects malformed file:/ and win32 leading slash, and refuses cwd realpath failure", async () => {
    const guard = createWorkspaceGuard({ cwd: "/repo", platform: "darwin", io: identityIo() })
    expect(await guard.authorize({ sessionId: "s1", action: "read", resources: ["FILE:///repo/src/a.ts"] })).toEqual({ kind: "allow" })
    expect(await guard.authorize({ sessionId: "s1", action: "read", resources: ["file:/etc/passwd"] })).toMatchObject({ kind: "deny" })

    const winGuard = createWorkspaceGuard({ cwd: "C:\\Repo", platform: "win32", io: identityIo() })
    expect(await winGuard.authorize({ sessionId: "s1", action: "edit", resources: ["/Repo/a.ts"] })).toMatchObject({ kind: "deny" })

    const failingCwd = createNativeFsMediator({
      resolveLiveTurn: () => ({ nativeSessionID: "s-bad-cwd", cwd: "/missing-cwd", turnId: 1 }),
      platform: "darwin",
      assertPermission: async () => undefined,
      io: {
        ...defaultFsIo,
        realpath: async () => { throw missing() },
      },
    })
    await expect(failingCwd.onReadTextFile({ sessionId: "s-bad-cwd", path: "/missing-cwd/a.ts" })).rejects.toThrow(/refused/)
  })

  test("rejects >16 MiB bounded reads and symlink-swap TOCTOU inside enqueueWrite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fs-toctou-"))
    try {
      const large = join(dir, "huge.bin")
      writeFileSync(large, new Uint8Array(16 * 1024 * 1024 + 8))
      await expect(defaultFsIo.readFile(large)).rejects.toThrow(/limit/i)

      const target = join(dir, "file.txt")
      writeFileSync(target, "initial")
      const outside = mkdtempSync(join(tmpdir(), "fs-outside-"))
      try {
        const evilTarget = join(outside, "pwn.txt")
        writeFileSync(evilTarget, "untouched")
        let realpathTargetCalls = 0
        let writes = 0
        const fsMed = createNativeFsMediator({
          resolveLiveTurn: () => ({ nativeSessionID: "s-toctou", cwd: dir, turnId: 1 }),
          assertPermission: async () => undefined,
          io: {
            ...defaultFsIo,
            realpath: async (p) => {
              if (p === target) {
                realpathTargetCalls += 1
                // Write #1: authorize (1) + reverify (2) -> target. Write #2: authorize (3) -> target, reverify (4) -> evilTarget.
                if (realpathTargetCalls >= 4) return evilTarget
              }
              return p
            },
            writeFile: async () => { writes += 1 },
          },
        })
        await fsMed.onWriteTextFile({ sessionId: "s-toctou", path: target, content: "ok" })
        expect(writes).toBe(1)
        await expect(fsMed.onWriteTextFile({ sessionId: "s-toctou", path: target, content: "evil" })).rejects.toThrow(/changed before write|refused/i)
        expect(writes).toBe(1)
      } finally {
        rmSync(outside, { recursive: true, force: true })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("mcp-bridge server enforces jsonrpc 2.0 and omits/refuses opencode_subagent when bridge is disabled", async () => {
    const server = await startSessionMcpBridge({
      parentSessionID: "s1",
      harnessProviderID: "devin",
      internalAgent: "devin",
      subagentPort: {
        listAgents: async () => [],
        executeSubagent: async () => ({ sessionID: "c1", status: "error", output: "no" }),
      },
      resolveBridge: () => false,
    })
    try {
      const headers = { authorization: `Bearer ${server.token}`, "content-type": "application/json" }
      const badRpc = await fetch(server.url, { method: "POST", headers, body: JSON.stringify({ id: 1, method: "tools/list" }) })
      expect(badRpc.status).toBe(200)
      expect(await badRpc.json()).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600 } })

      const listRes = await fetch(server.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) })
      expect(listRes.status).toBe(200)
      expect(await listRes.json()).toEqual({ jsonrpc: "2.0", id: 2, result: { tools: [] } })

      const callRes = await fetch(server.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "opencode_subagent", arguments: {} } }),
      })
      const callJson = await callRes.json()
      expect(callJson).toMatchObject({ jsonrpc: "2.0", id: 3, result: { isError: true } })
    } finally {
      await server.close()
    }
  })

  test("oauth-integration avoids chunk-split URL truncation and formats shell commands safely per OS", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oauth-test-"))
    try {
      const urlParts = ["https://accounts.example.com/o/oauth2/v2/auth?client_", "id=abc&scope=openid%20email ", "done\n"]
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const part of urlParts) controller.enqueue(new TextEncoder().encode(part))
          controller.close()
        },
      })
      let killed = false
      const kv = new Map<string, unknown>()
      const settingsStore = createProviderSettingsStore({
        storage: { get: async (k) => kv.get(k), set: async (k, v) => { kv.set(k, v) } },
      })
      const storage = { get: async (k: string) => kv.get(k), set: async (k: string, v: unknown) => { kv.set(k, v) } }
      const posixCrossOs = !isHostPlatformFs("linux")
      const posixRoot = posixCrossOs ? "/tmp/oauth-linux-test" : dir
      const posixFsCalls: { readonly mkdir: string[]; readonly rm: string[] } = { mkdir: [], rm: [] }
      const ctrl = createOAuthIntegrationController({
        profiles: [antigravityProfile, devinProfile],
        storage,
        settingsStore,
        cwd: posixRoot,
        accountsRoot: posixCrossOs ? `${posixRoot}/accounts` : join(dir, "accounts"),
        resolveBinary: () => "agy",
        onAuthChanged: async () => undefined,
        osEnv: { platform: "linux", arch: "x64", env: { HOME: posixRoot, XDG_CONFIG_HOME: posixRoot, XDG_DATA_HOME: posixRoot }, homedir: posixRoot },
        ...(posixCrossOs
          ? { fs: { mkdir: async (d) => { posixFsCalls.mkdir.push(d) }, rm: async (d) => { posixFsCalls.rm.push(d) } } }
          : {}),
        spawnProcess: () => ({
          stdout: stream,
          stderr: new ReadableStream({ start(c) { c.close() } }),
          exited: new Promise(() => undefined),
          kill: () => { killed = true },
        }),
      })
      const started = await ctrl.start({ harnessId: "antigravity" })
      expect(started.url).toBe("https://accounts.example.com/o/oauth2/v2/auth?client_id=abc&scope=openid%20email")
      await ctrl.dispose()
      expect(killed).toBe(true)
      if (posixCrossOs) {
        expect(posixFsCalls.mkdir).toHaveLength(1)
        expect(posixFsCalls.rm).toEqual(posixFsCalls.mkdir.slice(0, 1))
      }

      const cwdBefore = new Set(readdirSync(process.cwd()))
      const winMkdirs: string[] = []
      const winRms: string[] = []
      const winCtrl = createOAuthIntegrationController({
        profiles: [
          {
            ...devinProfile,
            signInAction: { target: { kind: "acp-or-default" }, args: ["auth", "login", "--label", "a b"] },
          },
        ],
        storage: { get: async () => undefined, set: async () => undefined },
        settingsStore,
        cwd: "C:\\Repo",
        accountsRoot: "C:\\Accounts",
        resolveBinary: () => "C:\\Program Files\\Devin\\devin.exe",
        onAuthChanged: async () => undefined,
        osEnv: { platform: "win32", arch: "x64", env: { USERPROFILE: "C:\\Users\\u", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, homedir: "C:\\Users\\u" },
        fs: { mkdir: async (d) => { winMkdirs.push(d) }, rm: async (d) => { winRms.push(d) } },
      })
      const winStart = await winCtrl.start({ harnessId: "devin" })
      expect(winStart.instructions).toContain('set "XDG_CONFIG_HOME=C:\\Accounts\\devin\\')
      expect(winStart.instructions).toContain('"C:\\Program Files\\Devin\\devin.exe" auth login --label "a b"')
      expect(winMkdirs).toHaveLength(5)
      expect(winMkdirs[0]).toMatch(/^C:\\Accounts\\devin\\acct_/)
      expect(winMkdirs.slice(1)).toEqual([
        `${winMkdirs[0]}\\config`,
        `${winMkdirs[0]}\\data`,
        `${winMkdirs[0]}\\appdata`,
        `${winMkdirs[0]}\\localappdata`,
      ])
      await winCtrl.dispose()
      expect(winRms).toEqual(winMkdirs.slice(0, 1))
      const leakedInCwd = readdirSync(process.cwd()).filter((entry) => !cwdBefore.has(entry) && entry.includes("\\"))
      expect(leakedInCwd).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
