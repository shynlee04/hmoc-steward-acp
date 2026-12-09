import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import {
  createHostPermissionBridge,
  HMOC_GATE_ID_META,
  HMOC_GATE_SOURCE_PREFIX,
  HostPermissionDeniedError,
} from "../src/opencode/host-permission"
import { resolveHostApiEndpoint } from "../src/opencode/native-host"
import { createHostCapabilities } from "../src/opencode/host-capabilities"
import { createNativeFsMediator, type NativeFsAssertInput } from "../src/opencode/native-fs"
import type { WorkspaceGuardInput } from "../src/opencode/workspace-guard"

type PermissionInput = Parameters<Plugin.Context["permission"]["assert"]>[0]

const request = {
  id: "per_request",
  sessionID: "ses_owner",
  agent: "executor",
  action: "edit",
  resources: ["/workspace/src/file.ts"],
  metadata: { origin: "foreign" },
}

const workspace: WorkspaceGuardInput = { cwd: "/workspace", platform: "darwin" }
const deps = {
  createPermissionBridge: createHostPermissionBridge,
  resolveEndpoint: () => resolveHostApiEndpoint({ env: {}, discover: async () => undefined }),
  workspace,
}

const recordingPermission = (denial?: Error) => ({
  requests: new Array<PermissionInput>(),
  async assert(input: PermissionInput) {
    this.requests.push(input)
    if (denial !== undefined) throw denial
  },
  async hook() {
    return { dispose: async () => {} }
  },
})

const admitted = (permission = recordingPermission(), overrides: Partial<typeof deps> = {}) => {
  const capabilities = createHostCapabilities({ permission }, { ...deps, ...overrides })
  if (capabilities.kind !== "admitted") throw new Error("host was refused")
  return capabilities
}

test("admitted host forwards a permission ask to OpenCode and returns its approval", async () => {
  const permission = recordingPermission()
  const capabilities = admitted(permission)
  expect(await capabilities.permissionBridge.ask(request)).toEqual({
    kind: "decided",
    id: "per_request",
    effect: "allow",
    reply: "once",
    source: "policy",
  })
  expect(permission.requests).toHaveLength(1)
  const forwarded = permission.requests[0]
  const correlation = forwarded?.metadata?.[HMOC_GATE_ID_META]
  expect(typeof correlation).toBe("string")
  if (typeof correlation !== "string") throw new Error("missing correlation")
  expect(correlation).not.toBe("per_request")
  expect(forwarded).toEqual({
    sessionID: "ses_owner",
    agent: "executor",
    action: "edit",
    resources: ["/workspace/src/file.ts"],
    metadata: { origin: "foreign", [HMOC_GATE_ID_META]: correlation },
    source: { type: "tool", messageID: `${HMOC_GATE_SOURCE_PREFIX}${correlation}`, id: correlation },
  })
})

test("host without permission.hook is refused — forced asks cannot be enforced", () => {
  const capabilities = createHostCapabilities({ permission: { assert: async () => {} } }, deps)
  expect(capabilities).toEqual({ kind: "refused", missingContract: "permission.hook" })
})

test("admitted host optionally binds permission.reply when the host provides it", async () => {
  type PermissionReplyInput = Parameters<Plugin.Context["permission"]["reply"]>[0]
  let rejectAssert: ((error: Error) => void) | undefined
  let capturedCorrelation: unknown
  const replies: PermissionReplyInput[] = []
  const permission = {
    marker: "bound-this",
    async assert(input: PermissionInput) {
      capturedCorrelation = input.metadata?.[HMOC_GATE_ID_META]
      return new Promise<void>((_resolve, reject) => { rejectAssert = reject })
    },
    async reply(input: PermissionReplyInput) {
      if (this.marker !== "bound-this") throw new Error("lost permission this binding")
      replies.push(input)
    },
    async hook() {
      return { dispose: async () => {} }
    },
  }
  const capabilities = createHostCapabilities({ permission }, deps)
  if (capabilities.kind !== "admitted") throw new Error("host was refused")

  const pending = capabilities.permissionBridge.ask(request)
  expect(typeof capturedCorrelation).toBe("string")
  if (typeof capturedCorrelation !== "string") throw new Error("missing correlation nonce")
  capabilities.permissionBridge.observeAsked({
    sessionID: "ses_owner",
    requestID: "per_host_cap_1",
    gateId: capturedCorrelation,
    sourceMessageID: `${HMOC_GATE_SOURCE_PREFIX}${capturedCorrelation}`,
  })
  await capabilities.permissionBridge.reject({ sessionID: "ses_owner", requestID: "per_request" })
  expect(replies).toEqual([{
    sessionID: "ses_owner",
    requestID: "per_host_cap_1",
    decision: "reject",
  }])
  rejectAssert?.(Object.assign(new Error("cancelled"), { _tag: "Permission.DeclinedError" }))
  expect(await pending).toEqual({
    kind: "decided",
    id: "per_request",
    effect: "deny",
    source: "user",
  })
})

test("missing permission.assert refuses admission before creating a bridge", () => {
  const untouched = {
    ...deps,
    createPermissionBridge: () => {
      throw new Error("must not create a permission bridge")
    },
    resolveEndpoint: async () => {
      throw new Error("must not look up a host endpoint")
    },
  }
  for (const ctx of [{}, { permission: {} }]) {
    expect(createHostCapabilities(ctx, untouched)).toEqual({
      kind: "refused",
      missingContract: "permission.assert",
    })
  }
})

test("host denial rejects the ask through the existing typed permission error while untyped errors rethrow as outages", async () => {
  const denial = Object.assign(new Error("operator blocked"), { _tag: "Tool.Error" })
  const permission = recordingPermission(denial)
  const capabilities = admitted(permission)

  const outcome = capabilities.permissionBridge.ask(request)
  await expect(outcome).rejects.toBeInstanceOf(HostPermissionDeniedError)
  await expect(outcome).rejects.toHaveProperty("cause", denial)
  expect(permission.requests.map(({ sessionID, action }) => [sessionID, action])).toEqual([["ses_owner", "edit"]])

  const unknownErr = new Error("unexpected db lock")
  const unknownPerm = recordingPermission(unknownErr)
  const unknownCap = admitted(unknownPerm)
  const unknownCaught = await unknownCap.permissionBridge.ask(request).then(() => undefined, (e: unknown) => e)
  expect(unknownCaught).toBe(unknownErr)
  expect(unknownCaught).not.toBeInstanceOf(HostPermissionDeniedError)
})

test("endpoint resolves lazily and reports absence instead of reusing a stale endpoint", async () => {
  let discoveries = 0
  const capabilities = admitted(recordingPermission(), {
    resolveEndpoint: () => resolveHostApiEndpoint({
      env: {},
      discover: async () => {
        discoveries++
        return discoveries === 1 ? { url: "http://127.0.0.1:4096" } : undefined
      },
    }),
  })

  expect(discoveries).toBe(0)
  expect(await capabilities.resolveEndpoint()).toEqual({
    kind: "available",
    endpoint: { url: "http://127.0.0.1:4096" },
  })
  expect(await capabilities.resolveEndpoint()).toEqual({ kind: "unavailable", reason: "endpoint-unresolved" })
})

test("endpoint resolver failure produces a typed unavailable verdict without exposing the error", async () => {
  const capabilities = admitted(recordingPermission(), {
    resolveEndpoint: async () => {
      throw new Error("resolver rejected")
    },
  })

  expect(await capabilities.resolveEndpoint()).toEqual({ kind: "unavailable", reason: "endpoint-resolution-failed" })
})

const workspaces = [
  {
    platform: "darwin",
    cwd: "/workspace",
    inside: "/workspace/src/file.ts",
    link: "/workspace/link",
    outside: "/outside/file.ts",
  },
  {
    platform: "win32",
    cwd: "C:\\Workspace",
    inside: "C:\\Workspace\\file.ts",
    link: "C:\\Workspace\\link",
    outside: "D:\\Outside\\file.ts",
  },
]

for (const { platform, cwd, inside, link, outside } of workspaces) {
  test(`workspace guard allows a contained edit and denies a canonical escape on ${platform}`, async () => {
    const capabilities = admitted(recordingPermission(), {
      workspace: {
        cwd,
        platform,
        io: {
          realpath: async (path) => path === link ? outside : path,
          lstat: async () => { throw new Error("unexpected lstat for existing path") },
          readlink: async () => { throw new Error("unexpected readlink for existing path") },
        },
      },
    })

    const scope = { sessionId: "foreign", action: "edit" }
    expect(await capabilities.workspaceGuard.authorize({ ...scope, resources: [inside] })).toEqual({ kind: "allow" })
    expect(await capabilities.workspaceGuard.authorize({ ...scope, resources: [link] })).toMatchObject({
      kind: "deny",
      attribution: "workspace",
    })
  })
}

test("workspace guard refuses shell effects even on a host with permission.assert", async () => {
  const capabilities = admitted()

  expect(await capabilities.workspaceGuard.authorize({
    sessionId: "foreign",
    action: "shell",
    resources: ["pwd"],
  })).toEqual({
    kind: "deny",
    reason: "workspace guard does not authorize shell",
    attribution: "workspace",
  })
})

test("wired hostCapabilities.workspaceGuard mediates native-fs symlink escapes while preserving host external_directory and read/edit assertions", async () => {
  const realpathCalls: string[] = []
  const writes: string[] = []
  const asserts: NativeFsAssertInput[] = []
  const capabilities = admitted(recordingPermission(), {
    workspace: {
      cwd: "/workspace",
      platform: "darwin",
      io: {
        realpath: async (p) => {
          realpathCalls.push(p)
          return p === "/workspace/link.txt" ? "/outside/secret.txt" : p
        },
        lstat: async () => ({ isSymbolicLink: () => false }),
        readlink: async () => "",
      },
    },
  })
  let guardResolved = 0
  const instrumentedGuard = {
    authorize: capabilities.workspaceGuard.authorize,
    contains: capabilities.workspaceGuard.contains,
    resolveCanonicalTarget: async (input: Parameters<typeof capabilities.workspaceGuard.resolveCanonicalTarget>[0]) => {
      guardResolved += 1
      return capabilities.workspaceGuard.resolveCanonicalTarget(input)
    },
  }
  const mediator = createNativeFsMediator({
    workspaceGuard: instrumentedGuard,
    platform: "darwin",
    resolveLiveTurn: () => ({ nativeSessionID: "ses_1", agent: "executor", cwd: "/workspace", turnId: 1 }),
    assertPermission: async (input) => { asserts.push(input) },
    io: {
      readFile: async (p) => `read:${p}`,
      writeFile: async (p, content) => { writes.push(`${p}=${content}`) },
      realpath: async (p) => {
        realpathCalls.push(p)
        return p === "/workspace/link.txt" ? "/outside/secret.txt" : p
      },
      lstat: async () => ({ isSymbolicLink: () => false }),
      readlink: async () => "",
    },
  })

  expect(await mediator.onReadTextFile({ sessionId: "foreign", path: "/workspace/link.txt" })).toEqual({
    content: "read:/outside/secret.txt",
  })
  await mediator.onWriteTextFile({ sessionId: "foreign", path: "/workspace/link.txt", content: "ok" })
  expect(guardResolved).toBe(3)
  expect(writes).toEqual(["/outside/secret.txt=ok"])
  expect(asserts.map((a) => [a.action, a.resources])).toEqual([
    ["read", ["link.txt"]],
    ["external_directory", ["/outside/*"]],
    ["read", ["/outside/secret.txt"]],
    ["edit", ["link.txt"]],
    ["external_directory", ["/outside/*"]],
    ["edit", ["/outside/secret.txt"]],
  ])
})
