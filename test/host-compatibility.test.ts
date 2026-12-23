import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import plugin from "../index"
import {
  HOST_MAX_MAJOR_EXCLUSIVE,
  HOST_MIN_VERSION,
  HOST_VERSION_RANGE,
  HostCompatibilityError,
  REQUIRED_SERVER_CONTRACTS,
  admitServerHost,
} from "../src/host-compatibility"
import type { RequiredHostContract } from "../src/host-compatibility"
import { classifyOpenCodeHostVersion } from "../src/host-detect-fold.mjs"
import { INSTALLER_TIMEOUT_MS } from "./support/timeouts"
import {
  admitHostDouble,
  deleteHostContextPath,
  hostDoubleCalls,
  hostDoubleProviderBase,
  hostDoubleProviderRows,
  hostStorage,
  parseHostDiagnostic,
  pluginHostDouble,
  setHostAppVersion,
} from "./support/plugin-host"
import type { PluginHostSpec } from "./support/plugin-host"

type Host = ReturnType<typeof pluginHostDouble>
type SetupContext = Parameters<typeof plugin.setup>[0]

const cleanups: Array<() => Promise<void> | void> = []
const errors: string[] = []
const originalError = console.error

const captureErrors = () => {
  errors.length = 0
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "))
  }
}

afterEach(async () => {
  console.error = originalError
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const hostRefusal = (cause: unknown): HostCompatibilityError => {
  if (!(cause instanceof HostCompatibilityError)) {
    throw new Error(`expected a typed HostCompatibilityError, got ${cause instanceof Error ? cause.message : String(cause)}`)
  }
  return cause
}

const boot = async (spec: PluginHostSpec = {}, mutate?: (ctx: SetupContext) => void): Promise<Host> => {
  captureErrors()
  const host = pluginHostDouble(spec)
  mutate?.(host.context)
  const cleanup = await plugin.setup(host.context)
  if (typeof cleanup === "function") cleanups.push(cleanup)
  return host
}

const bootRefused = async (mutate: (ctx: SetupContext) => void) => {
  captureErrors()
  const storage = hostStorage()
  const host = pluginHostDouble({ directory: process.cwd(), storage })
  mutate(host.context)
  const cause = await Promise.resolve(plugin.setup(host.context)).then(
    () => undefined,
    (reason: unknown) => reason,
  )
  const error = hostRefusal(cause)
  const diagnostic = parseHostDiagnostic(error.message)
  if (diagnostic === undefined) throw new Error(`refusal message carries no decodable diagnostic: ${error.message}`)
  return { host, error, diagnostic, storage }
}

const expectRefused = async (mutate: (ctx: SetupContext) => void, missingContract: string, version: string) => {
  const { host, error, diagnostic, storage } = await bootRefused(mutate)
  expect(diagnostic).toEqual(error.diagnostic)
  expect(diagnostic.feature).toBe("delegation")
  expect(diagnostic.version).toBe(version)
  expect(diagnostic.missingContract).toBe(missingContract)
  expect(diagnostic.remedy.length).toBeGreaterThan(0)
  expect(error.message.split('{"feature"')).toHaveLength(2)
  expect(errors.filter((line) => line.includes("missingContract"))).toHaveLength(0)
  expect(host.tools.size).toBe(0)
  expect(host.skills.size).toBe(0)
  expect(host.commands.size).toBe(0)
  expect(host.providers.size).toBe(0)
  expect(host.rpcRegistrations.size).toBe(0)
  expect(host.sessionHooks).toHaveLength(0)
  expect(host.prompts).toHaveLength(0)
  expect(host.languages.size).toBe(0)
  expect(storage.map.size).toBe(0)
  return { host, error, diagnostic }
}

const isRecordValue = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isCallableValue = (value: unknown): value is (...args: unknown[]) => unknown => typeof value === "function"

const asRecord = (value: unknown, label: string): Record<string, unknown> => {
  if (!isRecordValue(value)) throw new Error(`${label} is not a record`)
  return value
}

const callableAt = (record: Record<string, unknown>, key: string): ((...args: unknown[]) => unknown) => {
  const value = record[key]
  if (!isCallableValue(value)) throw new Error(`${key} is not callable`)
  return value
}

const recordAt = (record: Record<string, unknown>, key: string): Record<string, unknown> =>
  asRecord(record[key], key)

const disposableAt = (value: unknown): (() => Promise<void>) => {
  const record = asRecord(value, "registration")
  const dispose = record["dispose"]
  if (!isCallableValue(dispose)) throw new Error("registration carries no dispose")
  return async () => void await dispose()
}

const bareHost = (): Record<string, unknown> => ({
  app: { name: "opencode", version: "2.0.25" },
  location: { directory: "/tmp/host-double" },
  options: {},
  storage: {
    get: async () => undefined,
    set: async () => {},
    remove: async () => {},
  },
})

describe("REL-24 host admission — capability-only, version is diagnostic metadata", () => {
  test("older, newer, prerelease, malformed and unknown versions register when every required function is callable", async () => {
    const versions: Array<string | undefined> = [
      "1.9.9",
      "2.0.25",
      "2.1.3",
      "2.1.4",
      "2.4.2",
      "2.9.9",
      "3.0.0",
      "4.0.0",
      "2.4.2-beta.1",
      "3.0.0-rc.0+build.7",
      "2.4",
      "2.01.004",
      "2.4.02",
      "not-a-version",
      "",
      " \t ",
      undefined,
    ]
    for (const version of versions) {
      const host = await boot({}, (ctx) => setHostAppVersion(ctx, version))
      expect(errors.filter((line) => line.includes("missingContract"))).toHaveLength(0)
      expect([...host.providers.keys()].sort()).toEqual([
        "antigravity",
        "claude-acp",
        "cursor",
        "devin",
        "github-copilot-acp",
      ])
      expect([...host.tools.keys()]).toEqual(["hmoc_steward_doctor"])
      expect([...host.skills.keys()]).toEqual(["hmoc-steward-acp-onboarding"])
      expect([...host.commands.keys()]).toEqual(["acp-doctor"])
      expect([...host.rpcRegistrations.keys()]).toEqual(["hmoc-steward.providers"])
    }
  }, INSTALLER_TIMEOUT_MS)

  test("admission reports the trimmed app.version or unknown when absent", () => {
    const host = pluginHostDouble({ directory: process.cwd() })
    const cases: Array<[string | undefined, string]> = [
      ["1.9.9", "1.9.9"],
      ["3.0.0-rc.0+build.7", "3.0.0-rc.0+build.7"],
      ["not-a-version", "not-a-version"],
      ["  2.4.2  ", "2.4.2"],
      ["", "unknown"],
      [undefined, "unknown"],
    ]
    for (const [version, observed] of cases) {
      setHostAppVersion(host.context, version)
      expect(admitServerHost(host.context)).toEqual({ kind: "admitted", version: observed })
    }
  }, INSTALLER_TIMEOUT_MS)
})

describe("REL-24 host admission — required contracts", () => {
  // Every required contract names the exact context path a host may lose;
  // the Record over the exported union makes a new required contract fail
  // typecheck here instead of escaping the mutation matrix.
  const missingPaths: Record<RequiredHostContract, string> = {
    "tool.hook": "tool.hook",
    "provider.transform": "provider.transform",
    "provider.reload": "provider.reload",
    "agent.transform": "agent.transform",
    "aisdk.hook": "aisdk.hook",
    "session.hook": "session.hook",
    "session.get": "session.get",
    "session.create": "session.create",
    "session.prompt": "session.prompt",
    "permission.assert": "permission.assert",
    "permission.reply": "permission.reply",
    "permission.hook": "permission.hook",
    "storage.get": "storage.get",
    "storage.set": "storage.set",
    "event.subscribe": "event.subscribe",
  }

  test("the mutation matrix covers the exported required-contract union", () => {
    expect(Object.keys(missingPaths).sort()).toEqual(REQUIRED_SERVER_CONTRACTS.map((required) => required.contract).sort())
  }, INSTALLER_TIMEOUT_MS)

  test("a host without skill, command or RPC registration still serves native providers", async () => {
    const host = await boot({}, (ctx) => {
      expect(deleteHostContextPath(ctx, "skill.transform")).toBe(true)
      expect(deleteHostContextPath(ctx, "command.transform")).toBe(true)
      expect(Reflect.deleteProperty(ctx, "rpc")).toBe(true)
    })
    expect([...host.providers.keys()].sort()).toEqual([
      "antigravity",
      "claude-acp",
      "cursor",
      "devin",
      "github-copilot-acp",
    ])
    expect([...host.tools.keys()]).toEqual(["hmoc_steward_doctor"])
    expect(host.skills.size).toBe(0)
    expect(host.commands.size).toBe(0)
    expect(host.rpcRegistrations.size).toBe(0)
  }, INSTALLER_TIMEOUT_MS)

  test("a minimal host without tool.transform, skill.transform, or command.transform degrades with zero onboarding surfaces and all 5 providers registered", async () => {
    const host = await boot({}, (ctx) => {
      expect(deleteHostContextPath(ctx, "tool.transform")).toBe(true)
      expect(deleteHostContextPath(ctx, "skill.transform")).toBe(true)
      expect(deleteHostContextPath(ctx, "command.transform")).toBe(true)
    })
    expect([...host.providers.keys()].sort()).toEqual([
      "antigravity",
      "claude-acp",
      "cursor",
      "devin",
      "github-copilot-acp",
    ])
    expect(host.languages.size).toBe(5)
    expect(host.tools.size).toBe(0)
    expect(host.skills.size).toBe(0)
    expect(host.commands.size).toBe(0)
  }, INSTALLER_TIMEOUT_MS)

  for (const { contract } of REQUIRED_SERVER_CONTRACTS) {
    test(`missing ${contract} refuses with one typed diagnostic and zero registrations`, async () => {
      await expectRefused((ctx) => {
        expect(deleteHostContextPath(ctx, missingPaths[contract])).toBe(true)
      }, contract, "2.4.2")
    }, INSTALLER_TIMEOUT_MS)
  }

  test("incomplete hosts report the exact missing function plus observed or unknown version before any registration", async () => {
    const cases: Array<{ version: string | undefined; path: string; contract: string; observed: string }> = [
      { version: undefined, path: "tool.hook", contract: "tool.hook", observed: "unknown" },
      { version: "0.9.0", path: "permission.assert", contract: "permission.assert", observed: "0.9.0" },
      { version: "2.4.5", path: "permission.reply", contract: "permission.reply", observed: "2.4.5" },
      { version: "2.4.5", path: "session.create", contract: "session.create", observed: "2.4.5" },
      { version: "9.9.9-nightly.3", path: "storage.set", contract: "storage.set", observed: "9.9.9-nightly.3" },
    ]
    for (const row of cases) {
      await expectRefused((ctx) => {
        setHostAppVersion(ctx, row.version)
        expect(deleteHostContextPath(ctx, row.path)).toBe(true)
      }, row.contract, row.observed)
    }
  }, INSTALLER_TIMEOUT_MS)

  test("missing optional worktree does not refuse the server path", async () => {
    const host = await boot({ worktreeAbsent: true })
    expect(errors.filter((line) => line.includes("missingContract"))).toHaveLength(0)
    expect([...host.providers.keys()].sort()).toEqual([
      "antigravity",
      "claude-acp",
      "cursor",
      "devin",
      "github-copilot-acp",
    ])
    expect([...host.tools.keys()]).toEqual(["hmoc_steward_doctor"])
    expect([...host.skills.keys()]).toEqual(["hmoc-steward-acp-onboarding"])
    expect([...host.commands.keys()]).toEqual(["acp-doctor"])
    expect([...host.rpcRegistrations.keys()]).toEqual(["hmoc-steward.providers"])
  }, INSTALLER_TIMEOUT_MS)

  test("storage.scan is optional for native provider and hook registration", async () => {
    const host = await boot({}, (ctx) => {
      expect(deleteHostContextPath(ctx, "storage.scan")).toBe(true)
    })
    expect(errors.filter((line) => line.includes("missingContract"))).toHaveLength(0)
    expect([...host.providers.keys()].sort()).toEqual([
      "antigravity",
      "claude-acp",
      "cursor",
      "devin",
      "github-copilot-acp",
    ])
    expect([...host.tools.keys()]).toEqual(["hmoc_steward_doctor"])
    expect([...host.skills.keys()]).toEqual(["hmoc-steward-acp-onboarding"])
    expect([...host.commands.keys()]).toEqual(["acp-doctor"])
    expect([...host.rpcRegistrations.keys()]).toEqual(["hmoc-steward.providers"])
    expect(host.languages.size).toBe(5)
  }, INSTALLER_TIMEOUT_MS)
})

describe("REL-24 fixture stubs — recorded calls, provider replay and disposal", () => {
  test("provider transforms replay over the preseeded base and disposal withdraws their rows", async () => {
    const ctx = bareHost()
    hostDoubleProviderBase(ctx).set("seeded", {
      provider: { id: "seeded", package: "aisdk:seeded" },
      models: new Map([["seed-model", { id: "seed-model" }]]),
    })
    admitHostDouble(ctx)
    const provider = recordAt(ctx, "provider")
    const registration = await callableAt(provider, "transform")((editor: Record<string, unknown>) => {
      callableAt(editor, "add")({ info: { id: "plugin", package: "aisdk:plugin" }, models: [{ id: "m1" }, { id: "m2" }] })
    })
    const afterRegister = hostDoubleProviderRows(ctx)
    expect([...afterRegister.keys()].sort()).toEqual(["plugin", "seeded"])
    expect(afterRegister.get("plugin")?.models.size).toBe(2)
    expect(afterRegister.get("seeded")?.models.has("seed-model")).toBe(true)

    await callableAt(provider, "reload")()
    expect([...hostDoubleProviderRows(ctx).keys()].sort()).toEqual(["plugin", "seeded"])

    await disposableAt(registration)()
    const afterDispose = hostDoubleProviderRows(ctx)
    expect([...afterDispose.keys()]).toEqual(["seeded"])
    expect(afterDispose.get("seeded")?.models.has("seed-model")).toBe(true)
  }, INSTALLER_TIMEOUT_MS)

  test("a throwing transform commits nothing and leaves the previous provider view intact", async () => {
    const ctx = bareHost()
    admitHostDouble(ctx)
    const provider = recordAt(ctx, "provider")
    const registration = await callableAt(provider, "transform")((editor: Record<string, unknown>) => {
      callableAt(editor, "add")({ info: { id: "stable", package: "aisdk:stable" }, models: [{ id: "s1" }] })
    })
    expect([...hostDoubleProviderRows(ctx).keys()]).toEqual(["stable"])
    const rejected = await Promise.resolve(callableAt(provider, "transform")((editor: Record<string, unknown>) => {
      callableAt(editor, "add")({ info: { id: "temporary", package: "aisdk:temporary" }, models: [] })
      throw new Error("transform failed")
    })).then(
      () => undefined,
      (reason: unknown) => reason,
    )
    expect(rejected).toBeInstanceOf(Error)
    expect([...hostDoubleProviderRows(ctx).keys()]).toEqual(["stable"])
    await disposableAt(registration)()
    expect(hostDoubleProviderRows(ctx).size).toBe(0)
  }, INSTALLER_TIMEOUT_MS)

  test("hook, create, prompt and permission stubs record calls without inventing events", async () => {
    const ctx = bareHost()
    admitHostDouble(ctx)
    let invoked = 0
    const callback = () => {
      invoked += 1
    }
    await callableAt(recordAt(ctx, "tool"), "hook")("execute.before", callback)
    await callableAt(recordAt(ctx, "session"), "hook")("model.request", callback, { providerID: "devin" })
    await callableAt(recordAt(ctx, "aisdk"), "hook")("language", callback, { providerID: "devin" })
    const createdExplicit = await callableAt(recordAt(ctx, "session"), "create")({
      id: "ses_child_1",
      parentID: "ses_parent_1",
      agent: "devin-delegate",
    })
    const createdGenerated = await callableAt(recordAt(ctx, "session"), "create")({
      parentID: "ses_parent_1",
      title: "worker",
    })
    await callableAt(recordAt(ctx, "session"), "prompt")({ sessionID: "ses_1", text: "hello", delivery: "steer" })
    await callableAt(recordAt(ctx, "permission"), "assert")({ action: "read", resource: "README.md" })
    await callableAt(recordAt(ctx, "permission"), "reply")({ requestID: "perm_1", decision: "reject" })

    const calls = hostDoubleCalls(ctx)
    expect(invoked).toBe(0)
    expect(createdExplicit).toEqual({ id: "ses_child_1", parentID: "ses_parent_1", agent: "devin-delegate" })
    expect(createdGenerated).toEqual({ id: "ses_created_2", parentID: "ses_parent_1", title: "worker" })
    expect(calls.hooks.map((hook) => hook.surface)).toEqual(["tool", "session", "aisdk"])
    expect(calls.hooks.every((hook) => hook.callback === callback)).toBe(true)
    expect(calls.sessionCreates).toEqual([
      { id: "ses_child_1", parentID: "ses_parent_1", agent: "devin-delegate" },
      { parentID: "ses_parent_1", title: "worker" },
    ])
    expect(calls.prompts).toEqual([{ sessionID: "ses_1", text: "hello", delivery: "steer" }])
    expect(calls.permissionAsserts).toEqual([{ action: "read", resource: "README.md" }])
    expect(calls.permissionReplies).toEqual([{ requestID: "perm_1", decision: "reject" }])
    expect(calls.rpc).toEqual([])
  }, INSTALLER_TIMEOUT_MS)
})

describe("REL-24 declared install interval — installer and package peers", () => {
  test("package peers, shared classifier boundaries, and actual installer agree on their declared install interval with zero duplicate constants", () => {
    const packageSchema = z.object({
      dependencies: z.record(z.string(), z.string()),
      peerDependencies: z.record(z.string(), z.string()),
    })
    const pkg = packageSchema.parse(JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")))
    expect(pkg.peerDependencies["@opencode/plugin"]).toBe(HOST_VERSION_RANGE)
    expect(pkg.peerDependencies["@opencode/theme"]).toBeUndefined()
    expect(pkg.dependencies["@opencode/client"]).toBe(HOST_VERSION_RANGE)

    const minParts = HOST_MIN_VERSION.split(".").map(Number)
    const [minMajor, minMinor, minPatch] = [minParts[0]!, minParts[1]!, minParts[2]!]
    const belowFloor = `${minMajor}.${minMinor}.${minPatch - 1}`
    const floorPrerelease = `${HOST_MIN_VERSION}-rc.1`
    const floorHexPrerelease = `${HOST_MIN_VERSION}-0a1b2c3`
    const maxMinorHigh = `${HOST_MAX_MAJOR_EXCLUSIVE - 1}.99.99`
    const nextMajorPre = `${HOST_MAX_MAJOR_EXCLUSIVE}.0.0-rc.1`
    const nextMajor = `${HOST_MAX_MAJOR_EXCLUSIVE}.0.0`

    for (const rejected of [belowFloor, floorPrerelease, floorHexPrerelease, nextMajorPre, nextMajor, "not-a-version", ""]) {
      expect(classifyOpenCodeHostVersion(rejected), rejected).toMatchObject({
        supported: false,
        status: "unsupported",
        verdict: "mismatch",
        range: HOST_VERSION_RANGE,
      })
    }
    for (const admitted of [HOST_MIN_VERSION, `opencode v${HOST_MIN_VERSION}`, `${HOST_MIN_VERSION}+build.1`]) {
      expect(classifyOpenCodeHostVersion(admitted), admitted).toMatchObject({
        supported: true,
        status: "supported",
        verdict: "consistent",
        range: HOST_VERSION_RANGE,
      })
    }
    expect(classifyOpenCodeHostVersion(maxMinorHigh)).toMatchObject({
      supported: true,
      status: "supported",
      verdict: "newer",
      range: HOST_VERSION_RANGE,
    })

    const installerPath = fileURLToPath(new URL("../bin/hmoc-steward-acp.mjs", import.meta.url))
    const installer = readFileSync(installerPath, "utf8")
    expect(installer).toContain('from "../src/host-detect-fold.mjs"')
    expect(installer).toContain("classifyOpenCodeHostVersion(")
    expect(installer).not.toMatch(/(?:const|let|var|function)\s+(?:HOST_MIN_VERSION|HOST_MAX_MAJOR_EXCLUSIVE|HOST_VERSION_RANGE|classifyOpenCodeHostVersion)\b/)

    const root = mkdtempSync(join(tmpdir(), "rel24-bounds-"))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const bin = join(root, "bin")
    const home = join(root, "home")
    const xdgConfig = join(root, "xdg-config")
    const xdgData = join(root, "xdg-data")
    const project = join(root, "project")
    for (const d of [bin, home, xdgConfig, xdgData, project]) mkdirSync(d, { recursive: true })
    const writeExe = (name: string, body: string) => {
      const target = join(bin, name)
      writeFileSync(target, body, { mode: 0o755 })
      chmodSync(target, 0o755)
    }
    writeExe("devin", '#!/bin/sh\necho "devin 3000.17.27"\n')
    const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home, XDG_CONFIG_HOME: xdgConfig, XDG_DATA_HOME: xdgData }
    const runCheck = (banner: string) => {
      writeExe("opencode", `#!/bin/sh\necho "${banner}"\n`)
      return spawnSync(process.execPath, [installerPath, "--check", "--project", project], { env, encoding: "utf8" })
    }

    for (const bad of [belowFloor, floorPrerelease, floorHexPrerelease, nextMajorPre, nextMajor]) {
      expect(runCheck(bad).status, bad).toBe(1)
    }
    const floorRun = runCheck(`opencode v${HOST_MIN_VERSION}`)
    expect(floorRun.status, floorRun.stderr).toBe(0)
    expect(floorRun.stdout).toContain(`detected=${HOST_MIN_VERSION} status=supported verdict=consistent (within ${HOST_VERSION_RANGE}`)
    const newerRun = runCheck(`opencode v${maxMinorHigh}`)
    expect(newerRun.status, newerRun.stderr).toBe(0)
    expect(newerRun.stderr).toContain("verdict=newer")
    expect(newerRun.stdout).toContain(`detected=${maxMinorHigh} status=supported verdict=newer (within ${HOST_VERSION_RANGE}`)
  }, INSTALLER_TIMEOUT_MS)
})
