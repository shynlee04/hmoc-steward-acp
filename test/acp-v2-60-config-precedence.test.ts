import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { isWindowsPlatform, resolveCrossOsEnv } from "../src/cross-os-platform"
import {
  parseOverrideDocumentSliceStrict,
  resolveStoredProviderOverride,
  updateProviderOverrideDocument,
  type DeclarativeProviderOverride,
  type ProviderOverrideDocumentSlice,
} from "../src/core/config-precedence"
import { registerStewardProviderRpc } from "../src/delegation/provider-rpc"
import { setupDelegation } from "../src/delegation/server"
import { githubCopilotProfile } from "../src/harness-profile"
import { createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { STEWARD_PROVIDER_RPC } from "../src/protocol/provider-rpc"
import { createMemorySecretStore } from "./support/memory-secret-store"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"

const tempDirs: string[] = []
const makeDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const providerRows = (result: unknown): Array<Record<string, unknown>> => {
  if (!isRecord(result) || !Array.isArray(result.providers)) return []
  return result.providers.filter(isRecord)
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const projectScope = (directory: string) => ({ kind: "project", directory }) as const

const newStore = (storage: ReturnType<typeof hostStorage>, directory: string, declarativeFor?: () => DeclarativeProviderOverride) => {
  const osEnv = resolveCrossOsEnv({ env: { HOME: directory, XDG_DATA_HOME: directory }, homedir: directory })
  return createProviderSettingsStore({
    storage,
    secretStore: createMemorySecretStore(),
    osEnv,
    activeProjectDirectory: directory,
    ...(declarativeFor === undefined ? {} : { declarativeFor }),
  })
}

describe("declarative provider precedence", () => {
  test("live project KV edits apply immediately and a declarative edit supersedes only the edited field", async () => {
    const dir = makeDir("precedence-fields-")
    const storage = hostStorage()
    let declarative: DeclarativeProviderOverride = {
      binaryPath: "/decl/old-devin",
      bridgeMode: false,
    }
    const store = newStore(storage, dir, () => declarative)
    const scope = projectScope(dir)

    await store.setBinaryPath(scope, "devin", "/live/devin")
    await store.setBridgeMode(scope, "devin", "same-provider")
    await store.setEnabled(scope, "devin", false)

    const before = await store.getEffectiveOverrideDetail(scope, "devin")
    expect(before.override).toEqual({
      enabled: false,
      binaryPath: "/live/devin",
      bridgeMode: "same-provider",
    })
    expect(before.sources).toEqual({
      enabled: "project-kv",
      binaryPath: "project-kv",
      bridgeMode: "project-kv",
    })
    expect(store.cachedBinaryPath("devin")).toBe("/live/devin")

    declarative = { binaryPath: "/decl/new-devin", bridgeMode: false }
    const after = await store.getEffectiveOverrideDetail(scope, "devin")
    expect(after.override).toEqual({
      enabled: false,
      binaryPath: "/decl/new-devin",
      bridgeMode: "same-provider",
    })
    expect(after.sources).toEqual({
      enabled: "project-kv",
      binaryPath: "declarative",
      bridgeMode: "project-kv",
    })
    await store.refreshCache(dir)
    expect(store.cachedBinaryPath("devin")).toBe("/decl/new-devin")

    const restarted = newStore(storage, dir, () => declarative)
    expect(await restarted.getEffectiveOverrideDetail(scope, "devin")).toEqual(after)

    declarative = { binaryPath: "/decl/new-devin", bridgeMode: true }
    const narrowed = await restarted.getEffectiveOverrideDetail(scope, "devin")
    expect(narrowed.override.bridgeMode).toBe(true)
    expect(narrowed.sources.bridgeMode).toBe("declarative")
  })

  test("legacy unstamped KV yields to an explicit declarative field and survives while omitted", async () => {
    const dir = makeDir("precedence-legacy-")
    const storage = hostStorage()
    const scope = projectScope(dir)
    const legacy = newStore(storage, dir)
    await legacy.setBinaryPath(scope, "devin", "/legacy/devin")
    await legacy.setBridgeMode(scope, "devin", false)
    await legacy.setBinaryPath(scope, "devin", null)

    const omitted = await newStore(storage, dir, () => ({})).getEffectiveOverrideDetail(scope, "devin")
    expect(omitted.override).toEqual({ binaryPath: null, bridgeMode: false })
    expect(omitted.sources.binaryPath).toBe("project-kv")
    expect(omitted.sources.bridgeMode).toBe("project-kv")
    expect(omitted.sources.enabled).toBe("default")

    const explicit = await newStore(storage, dir, () => ({ binaryPath: "/decl/devin" })).getEffectiveOverrideDetail(scope, "devin")
    expect(explicit.override).toEqual({ binaryPath: "/decl/devin", bridgeMode: false })
    expect(explicit.sources.binaryPath).toBe("declarative")
    expect(explicit.sources.bridgeMode).toBe("project-kv")
  })

  test("project KV overrides global KV only in project scope and a stale project field falls back per field", async () => {
    const dir = makeDir("precedence-scopes-")
    const storage = hostStorage()
    let declarative: DeclarativeProviderOverride = {}
    const store = newStore(storage, dir, () => declarative)
    const scope = projectScope(dir)

    await store.setBridgeMode({ kind: "global" }, "devin", "same-provider")
    await store.setBinaryPath({ kind: "global" }, "devin", "/global/devin")
    await store.setBridgeMode(scope, "devin", false)

    const project = await store.getEffectiveOverrideDetail(scope, "devin")
    expect(project.override).toEqual({ binaryPath: "/global/devin", bridgeMode: false })
    expect(project.sources).toEqual({
      enabled: "default",
      binaryPath: "global-kv",
      bridgeMode: "project-kv",
    })

    const global = await store.getEffectiveOverrideDetail({ kind: "global" }, "devin")
    expect(global.override).toEqual({ binaryPath: "/global/devin", bridgeMode: "same-provider" })
    expect(global.sources).toEqual({
      enabled: "default",
      binaryPath: "global-kv",
      bridgeMode: "global-kv",
    })

    declarative = { bridgeMode: true }
    const changed = await store.getEffectiveOverrideDetail(scope, "devin")
    expect(changed.override).toEqual({ binaryPath: "/global/devin", bridgeMode: true })
    expect(changed.sources.bridgeMode).toBe("declarative")
    expect(changed.sources.binaryPath).toBe("global-kv")
  })

  test("global KV writes are not dropped for projects omitting the option and yield to changed declarative values", async () => {
    const dirA = makeDir("precedence-global-a-")
    const dirB = makeDir("precedence-global-b-")
    const storage = hostStorage()
    const storeA = newStore(storage, dirA, () => ({ binaryPath: "/decl/devin", bridgeMode: false }))
    await storeA.setBridgeMode({ kind: "global" }, "devin", "same-provider")
    await storeA.setBinaryPath({ kind: "global" }, "devin", "/global/devin")
    const globalDoc = await storeA.readScope({ kind: "global" })
    expect(Object.values(globalDoc.projectDeclarativeFingerprints ?? {}).some((table) => table.devin?.bridgeMode !== undefined)).toBe(true)

    const live = await storeA.getEffectiveOverrideDetail(projectScope(dirA), "devin")
    expect(live.override.bridgeMode).toBe("same-provider")
    expect(live.sources.bridgeMode).toBe("global-kv")

    const storeB = newStore(storage, dirB, () => ({}))
    const detail = await storeB.getEffectiveOverrideDetail(projectScope(dirB), "devin")
    expect(detail.override).toEqual({ binaryPath: "/global/devin", bridgeMode: "same-provider" })
    expect(detail.sources.binaryPath).toBe("global-kv")
    expect(detail.sources.bridgeMode).toBe("global-kv")
    const explicit = await newStore(storage, dirB, () => ({ bridgeMode: true })).getEffectiveOverrideDetail(projectScope(dirB), "devin")
    expect(explicit.override).toEqual({ binaryPath: "/global/devin", bridgeMode: true })
    expect(explicit.sources.binaryPath).toBe("global-kv")
    expect(explicit.sources.bridgeMode).toBe("declarative")
    const edited = await newStore(storage, dirA, () => ({ binaryPath: "/decl/devin", bridgeMode: true })).getEffectiveOverrideDetail(projectScope(dirA), "devin")
    expect(edited.override.bridgeMode).toBe(true)
    expect(edited.sources.bridgeMode).toBe("declarative")
    expect(edited.override.binaryPath).toBe("/global/devin")
    expect(edited.sources.binaryPath).toBe("global-kv")
  })

  test("declarative removal reverts a stamped KV override to default", async () => {
    const dir = makeDir("precedence-clear-")
    const storage = hostStorage()
    const scope = projectScope(dir)
    let declarative: DeclarativeProviderOverride = { binaryPath: "/decl/devin", bridgeMode: false }
    const store = newStore(storage, dir, () => declarative)
    await store.setBinaryPath(scope, "devin", "/live/devin")
    await store.setBridgeMode(scope, "devin", "same-provider")
    expect((await store.getEffectiveOverrideDetail(scope, "devin")).sources.binaryPath).toBe("project-kv")

    const stamped = await store.readScope(scope)
    expect(stamped.declarativeFingerprints?.devin?.bridgeMode).toBeDefined()
    expect(stamped.declarativeFingerprints?.devin?.binaryPath).toBeDefined()

    declarative = { bridgeMode: "same-provider" }
    const detail = await store.getEffectiveOverrideDetail(scope, "devin")
    expect(detail.override).toEqual({ bridgeMode: "same-provider" })
    expect(detail.sources).toEqual({
      enabled: "default",
      binaryPath: "default",
      bridgeMode: "declarative",
    })
  })

  test("cross-scope reads and writes never leak active-project declarative options into global or sibling projects", async () => {
    const dirA = makeDir("precedence-leak-a-")
    const dirB = makeDir("precedence-leak-b-")
    const storage = hostStorage()
    const storeA = newStore(storage, dirA, () => ({
      binaryPath: "/decl/a/devin",
      bridgeMode: false,
    }))

    const globalView = await storeA.getEffectiveOverrideDetail({ kind: "global" }, "devin")
    expect(globalView.override).toEqual({})
    expect(globalView.sources).toEqual({
      enabled: "default",
      binaryPath: "default",
      bridgeMode: "default",
    })

    const siblingView = await storeA.getEffectiveOverrideDetail(projectScope(dirB), "devin")
    expect(siblingView.override).toEqual({})
    expect(siblingView.sources).toEqual({
      enabled: "default",
      binaryPath: "default",
      bridgeMode: "default",
    })

    await storeA.setBinaryPath(projectScope(dirB), "devin", "/custom/b/devin")
    await storeA.setBridgeMode(projectScope(dirB), "devin", "same-provider")
    const dirBDoc = await storeA.readScope(projectScope(dirB))
    expect(dirBDoc.declarativeFingerprints).toBeUndefined()

    const storeB = newStore(storage, dirB, () => ({
      binaryPath: "/decl/b/devin",
      bridgeMode: false,
    }))
    await storeB.setBinaryPath(projectScope(dirB), "devin", "/live/b/devin")
    await storeB.setBridgeMode(projectScope(dirB), "devin", "same-provider")
    const stampedDirB = await storeB.readScope(projectScope(dirB))
    expect(stampedDirB.declarativeFingerprints?.devin?.binaryPath).toBeDefined()
    expect(stampedDirB.declarativeFingerprints?.devin?.bridgeMode).toBeDefined()

    const crossRead = await storeA.getEffectiveOverrideDetail(projectScope(dirB), "devin")
    expect(crossRead.override).toEqual({
      binaryPath: "/live/b/devin",
      bridgeMode: "same-provider",
    })
    expect(crossRead.sources).toEqual({
      enabled: "default",
      binaryPath: "project-kv",
      bridgeMode: "project-kv",
    })
  })

  test("multi-project global KV edits record per-project fingerprints without thrashing sibling projects", async () => {
    const dirA = makeDir("precedence-multi-a-")
    const dirB = makeDir("precedence-multi-b-")
    const dirC = makeDir("precedence-multi-c-")
    const storage = hostStorage()
    let declA: DeclarativeProviderOverride = { bridgeMode: false }
    const declB: DeclarativeProviderOverride = { bridgeMode: "same-provider" }
    const storeA = newStore(storage, dirA, () => declA)
    const storeB = newStore(storage, dirB, () => declB)
    const storeC = newStore(storage, dirC, () => ({}))

    await storeA.setBridgeMode({ kind: "global" }, "devin", true)
    expect(await storeA.getEffectiveOverrideDetail(projectScope(dirA), "devin")).toMatchObject({
      override: { bridgeMode: true },
      sources: { bridgeMode: "global-kv" },
    })
    expect(await storeA.getEffectiveOverrideDetail({ kind: "global" }, "devin")).toMatchObject({
      override: { bridgeMode: true },
      sources: { bridgeMode: "global-kv" },
    })
    expect(await storeC.getEffectiveOverrideDetail(projectScope(dirC), "devin")).toMatchObject({
      override: { bridgeMode: true },
      sources: { bridgeMode: "global-kv" },
    })
    expect(await storeB.getEffectiveOverrideDetail(projectScope(dirB), "devin")).toMatchObject({
      override: { bridgeMode: "same-provider" },
      sources: { bridgeMode: "declarative" },
    })

    await storeB.setBridgeMode({ kind: "global" }, "devin", "same-provider-auto")
    expect(await storeB.getEffectiveOverrideDetail(projectScope(dirB), "devin")).toMatchObject({
      override: { bridgeMode: "same-provider-auto" },
      sources: { bridgeMode: "global-kv" },
    })
    expect(await storeA.getEffectiveOverrideDetail(projectScope(dirA), "devin")).toMatchObject({
      override: { bridgeMode: "same-provider-auto" },
      sources: { bridgeMode: "global-kv" },
    })

    declA = { bridgeMode: "same-provider" }
    expect(await storeA.getEffectiveOverrideDetail(projectScope(dirA), "devin")).toMatchObject({
      override: { bridgeMode: "same-provider" },
      sources: { bridgeMode: "declarative" },
    })
    expect(await storeB.getEffectiveOverrideDetail(projectScope(dirB), "devin")).toMatchObject({
      override: { bridgeMode: "same-provider-auto" },
      sources: { bridgeMode: "global-kv" },
    })
    expect(await storeC.getEffectiveOverrideDetail(projectScope(dirC), "devin")).toMatchObject({
      override: { bridgeMode: "same-provider-auto" },
      sources: { bridgeMode: "global-kv" },
    })
  })

  test("legacy scalar global declarativeFingerprints remain readable and yield on declarative change", async () => {
    const dir = makeDir("precedence-legacy-global-")
    const storage = hostStorage()
    const decl: DeclarativeProviderOverride = { bridgeMode: false }
    const store = newStore(storage, dir, () => decl)
    await store.setBridgeMode({ kind: "global" }, "devin", true)
    const modernDoc = await store.readScope({ kind: "global" })
    const fp = Object.values(modernDoc.projectDeclarativeFingerprints ?? {})[0]?.devin?.bridgeMode
    expect(typeof fp).toBe("string")
    await storage.set("provider-settings/global", {
      v: 1,
      overrides: { devin: { bridgeMode: true } },
      customProviders: [],
      env: [],
      declarativeFingerprints: { devin: { bridgeMode: fp } },
    })
    expect(await store.getEffectiveOverrideDetail(projectScope(dir), "devin")).toMatchObject({
      override: { bridgeMode: true },
      sources: { bridgeMode: "global-kv" },
    })
    const edited = newStore(storage, dir, () => ({ bridgeMode: "same-provider" }))
    expect(await edited.getEffectiveOverrideDetail(projectScope(dir), "devin")).toMatchObject({
      override: { bridgeMode: "same-provider" },
      sources: { bridgeMode: "declarative" },
    })
  })

  test("updateProviderOverrideDocument guards prototype keys without polluting Object.prototype", () => {
    const initial = { overrides: {} }
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const updated = updateProviderOverrideDocument(
        initial,
        key,
        "bridgeMode",
        { kind: "project-doc", fingerprint: "fp" },
        {},
        (cur) => ({ ...cur, bridgeMode: false }),
      )
      expect(updated).toBe(initial)
      expect(Object.hasOwn(updated.overrides, key)).toBe(false)
      expect(Reflect.get(Object.prototype, "bridgeMode")).toBeUndefined()

      const unsafeGlobal = updateProviderOverrideDocument(
        initial,
        "devin",
        "bridgeMode",
        { kind: "global-doc", projectKey: key, fingerprint: "fp" },
        {},
        (cur) => ({ ...cur, bridgeMode: false }),
      )
      expect(unsafeGlobal).toBe(initial)
      expect(Object.hasOwn(unsafeGlobal.overrides, "devin")).toBe(false)
      expect(Reflect.get(Object.prototype, "bridgeMode")).toBeUndefined()
    }

    const inheritedRaw: Record<string, unknown> = Object.create({
      overrides: { devin: { enabled: false, binaryPath: "/proto/devin", bridgeMode: false, runtimeVariant: "cli" } },
      declarativeFingerprints: { devin: { binaryPath: "proto-fp" } },
      projectDeclarativeFingerprints: { projA: { devin: { binaryPath: "proto-fp" } } },
    })
    expect(parseOverrideDocumentSliceStrict(inheritedRaw)).toEqual({ kind: "ok", slice: { overrides: {} } })

    const inheritedOverrideEntry: Record<string, unknown> = Object.create({
      enabled: false,
      binaryPath: "/proto/devin",
      bridgeMode: false,
      runtimeVariant: "cli",
    })
    const inheritedFpEntry: Record<string, unknown> = Object.create({ binaryPath: "proto-fp" })
    expect(
      parseOverrideDocumentSliceStrict({
        overrides: { devin: inheritedOverrideEntry },
        declarativeFingerprints: { devin: inheritedFpEntry },
      }),
    ).toEqual({ kind: "ok", slice: { overrides: { devin: {} } } })

    const declFpMatch = resolveStoredProviderOverride({
      scope: "project",
      harnessId: "devin",
      globalDoc: { overrides: {} },
      projectDoc: {
        overrides: { devin: { binaryPath: "/live/devin" } },
        declarativeFingerprints: { devin: Object.create({ binaryPath: "should-not-match" }) },
      },
      declarative: { binaryPath: "/decl/devin" },
    })
    expect(declFpMatch.override.binaryPath).toBe("/decl/devin")
    expect(declFpMatch.sources.binaryPath).toBe("declarative")

    const inheritedDeclarative: DeclarativeProviderOverride = Object.create({ binaryPath: "/proto/decl" })
    const inheritedDeclResult = resolveStoredProviderOverride({
      scope: "project",
      harnessId: "devin",
      globalDoc: { overrides: {} },
      declarative: inheritedDeclarative,
    })
    expect(inheritedDeclResult.override).toEqual({})
    expect(inheritedDeclResult.sources.binaryPath).toBe("default")

    const unsanitized: unknown = JSON.parse(
      '{"overrides":{"__proto__":{"binaryPath":"/bad"},"devin":{"binaryPath":"/ok","runtimeVariant":"cli"}},"declarativeFingerprints":{"__proto__":{"binaryPath":"bad"},"devin":{"__proto__":"bad","binaryPath":"fp1"}},"projectDeclarativeFingerprints":{"__proto__":{"devin":{"binaryPath":"bad"}},"projA":{"__proto__":{"binaryPath":"bad"},"devin":{"__proto__":"bad","binaryPath":"fp1","runtimeVariant":"fp2"}}}}',
    )
    if (!isRecord(unsanitized)) throw new Error("expected object")
    const parsedUnsanitized = parseOverrideDocumentSliceStrict(unsanitized)
    expect(parsedUnsanitized.kind).toBe("invalid")

    const withOwnKey = <T>(base: Record<string, T>, key: string, value: T): Record<string, T> => {
      Object.defineProperty(base, key, { value, enumerable: true, configurable: true, writable: true })
      return base
    }
    const rawDoc: ProviderOverrideDocumentSlice = {
      overrides: withOwnKey({ devin: { binaryPath: "/ok", bridgeMode: false } }, "__proto__", { binaryPath: "/bad" }),
      declarativeFingerprints: withOwnKey(
        { devin: withOwnKey({ binaryPath: "fp1" }, "__proto__", "bad") },
        "__proto__",
        { binaryPath: "bad" },
      ),
      projectDeclarativeFingerprints: withOwnKey(
        {
          projA: withOwnKey(
            { devin: withOwnKey({ binaryPath: "fp1", bridgeMode: "fp2" }, "__proto__", "bad") },
            "__proto__",
            { binaryPath: "bad" },
          ),
        },
        "__proto__",
        { devin: { binaryPath: "bad" } },
      ),
    }
    const mutatedProject = updateProviderOverrideDocument(
      rawDoc,
      "devin",
      "binaryPath",
      { kind: "project-doc", fingerprint: "fp-next" },
      {},
      (cur) => ({ ...cur, binaryPath: "/updated" }),
    )
    expect(Object.hasOwn(mutatedProject.overrides, "__proto__")).toBe(false)
    expect(Object.hasOwn(mutatedProject.declarativeFingerprints ?? {}, "__proto__")).toBe(false)
    expect(Object.hasOwn(mutatedProject.declarativeFingerprints?.devin ?? {}, "__proto__")).toBe(false)

    const clearedGlobal = updateProviderOverrideDocument(
      rawDoc,
      "devin",
      "bridgeMode",
      { kind: "global-doc", projectKey: "projA", fingerprint: undefined },
      {},
      (cur) => {
        const { bridgeMode: _, ...rest } = cur
        return rest
      },
    )
    expect(Object.hasOwn(clearedGlobal.projectDeclarativeFingerprints ?? {}, "__proto__")).toBe(false)
    expect(Object.hasOwn(clearedGlobal.projectDeclarativeFingerprints?.projA ?? {}, "__proto__")).toBe(false)
    expect(Object.hasOwn(clearedGlobal.projectDeclarativeFingerprints?.projA?.devin ?? {}, "__proto__")).toBe(false)
    expect(Reflect.get(Object.prototype, "binaryPath")).toBeUndefined()
  })

  test("declarative-only values surface as declarative without altering stored KV overrides", async () => {
    const dir = makeDir("precedence-declarative-")
    const storage = hostStorage()
    const scope = projectScope(dir)
    const store = newStore(storage, dir, () => ({ binaryPath: "/decl/devin", bridgeMode: false }))
    const detail = await store.getEffectiveOverrideDetail(scope, "devin")
    expect(detail.override).toEqual({
      binaryPath: "/decl/devin",
      bridgeMode: false,
    })
    expect(detail.sources).toEqual({
      enabled: "default",
      binaryPath: "declarative",
      bridgeMode: "declarative",
    })
    expect((await store.readScope(scope)).overrides).toEqual({})
  })

  test("persisted KV documents containing retired runtimeVariant decode cleanly and omit runtimeVariant", async () => {
    const dir = makeDir("precedence-legacy-rv-")
    const storage = hostStorage()
    const scope = projectScope(dir)
    const validBinFp = "b".repeat(64)
    const sliceRes = parseOverrideDocumentSliceStrict({
      overrides: {
        "github-copilot": { enabled: true, binaryPath: "/opt/copilot", runtimeVariant: "language-server" },
      },
      declarativeFingerprints: {
        "github-copilot": { binaryPath: validBinFp, runtimeVariant: "fp-rv" },
      },
      projectDeclarativeFingerprints: {
        projA: {
          "github-copilot": { runtimeVariant: "fp-rv" },
        },
      },
    })
    expect(sliceRes.kind).toBe("ok")
    if (sliceRes.kind !== "ok") throw new Error("expected valid legacy slice")
    const slice = sliceRes.slice
    expect(slice.overrides["github-copilot"]).toEqual({ enabled: true, binaryPath: "/opt/copilot" })
    expect(Object.hasOwn(slice.overrides["github-copilot"] ?? {}, "runtimeVariant")).toBe(false)
    expect(slice.declarativeFingerprints?.["github-copilot"]).toEqual({ binaryPath: validBinFp })
    expect(slice.projectDeclarativeFingerprints).toBeUndefined()

    await storage.set("provider-settings/global", {
      v: 1,
      overrides: { "github-copilot": { bridgeMode: false, runtimeVariant: "language-server" } },
      customProviders: [],
      env: [],
      declarativeFingerprints: { "github-copilot": { runtimeVariant: "old-fp" } },
    })
    const store = newStore(storage, dir, () => ({}))
    const doc = await store.readScope({ kind: "global" })
    expect(doc.overrides["github-copilot"]).toEqual({ bridgeMode: false })
    expect(Object.hasOwn(doc.overrides["github-copilot"] ?? {}, "runtimeVariant")).toBe(false)
    const detail = await store.getEffectiveOverrideDetail(scope, "github-copilot")
    expect(detail.override).toEqual({ bridgeMode: false })
    expect(Object.hasOwn(detail.sources, "runtimeVariant")).toBe(false)
  })

  test("F-12: declarative optIn is fingerprinted under enabled so opencode.json optIn edits supersede older KV toggles until re-toggled", async () => {
    const dir = makeDir("precedence-optin-fp-")
    const otherDir = makeDir("precedence-optin-fp-other-")
    const storage = hostStorage()
    const scope = projectScope(dir)
    let declarative: DeclarativeProviderOverride = { optIn: true }
    const store = newStore(storage, dir, () => declarative)

    // Initial declarative optIn: true applies cleanly.
    expect(await store.getEffectiveOverrideDetail(scope, "claude-acp")).toMatchObject({
      override: { enabled: true },
      sources: { enabled: "declarative" },
    })

    // Fresh /acp-harnesses toggle OFF stamps the current optIn: true fingerprint and wins.
    await store.setEnabled(scope, "claude-acp", false)
    const stampedDoc = await store.readScope(scope)
    expect(stampedDoc.declarativeFingerprints?.["claude-acp"]?.enabled).toBeDefined()
    expect(await store.getEffectiveOverrideDetail(scope, "claude-acp")).toMatchObject({
      override: { enabled: false },
      sources: { enabled: "project-kv" },
    })

    // Editing opencode.json optIn to false invalidates the stale KV fingerprint; declarative takes over.
    declarative = { optIn: false }
    expect(await store.getEffectiveOverrideDetail(scope, "claude-acp")).toMatchObject({
      override: { enabled: false },
      sources: { enabled: "declarative" },
    })

    // Re-toggling ON in /acp-harnesses stamps optIn: false and wins again.
    await store.setEnabled(scope, "claude-acp", true)
    expect(await store.getEffectiveOverrideDetail(scope, "claude-acp")).toMatchObject({
      override: { enabled: true },
      sources: { enabled: "project-kv" },
    })

    // Editing opencode.json optIn back to true supersedes the prior KV toggle until re-toggled.
    declarative = { optIn: true }
    expect(await store.getEffectiveOverrideDetail(scope, "claude-acp")).toMatchObject({
      override: { enabled: true },
      sources: { enabled: "declarative" },
    })

    // Removing optIn from opencode.json reverts a stamped KV override to default.
    declarative = {}
    expect(await store.getEffectiveOverrideDetail(scope, "claude-acp")).toMatchObject({
      override: {},
      sources: { enabled: "default" },
    })

    // Global KV setEnabled stamps projectDeclarativeFingerprints for the active project without blocking sibling projects omitting optIn.
    declarative = { optIn: true }
    const globalStore = newStore(storage, dir, () => declarative)
    await globalStore.setEnabled({ kind: "global" }, "github-copilot", false)
    const globalDoc = await globalStore.readScope({ kind: "global" })
    expect(
      Object.values(globalDoc.projectDeclarativeFingerprints ?? {}).some(
        (table) => table["github-copilot"]?.enabled !== undefined,
      ),
    ).toBe(true)
    expect(await globalStore.getEffectiveOverrideDetail(scope, "github-copilot")).toMatchObject({
      override: { enabled: false },
      sources: { enabled: "global-kv" },
    })
    const siblingStore = newStore(storage, otherDir, () => ({}))
    expect(await siblingStore.getEffectiveOverrideDetail(projectScope(otherDir), "github-copilot")).toMatchObject({
      override: { enabled: false },
      sources: { enabled: "global-kv" },
    })
    declarative = { optIn: false }
    expect(await globalStore.getEffectiveOverrideDetail(scope, "github-copilot")).toMatchObject({
      override: { enabled: false },
      sources: { enabled: "declarative" },
    })
  })

  test("M1: removing declarative optIn invalidates both project-kv and global-kv enabled toggles stamped against optIn while preserving sibling projects", async () => {
    const dir = makeDir("precedence-m1-optin-remove-")
    const siblingDir = makeDir("precedence-m1-sibling-")
    const storage = hostStorage()
    const scope = projectScope(dir)
    const siblingScope = projectScope(siblingDir)

    let declarative: DeclarativeProviderOverride = { optIn: false }
    const store = newStore(storage, dir, () => declarative)

    // 1. Project scope: stamp enabled: true against optIn: false, then remove optIn.
    await store.setEnabled(scope, "claude-acp", true)
    expect(await store.getEffectiveOverrideDetail(scope, "claude-acp")).toMatchObject({
      override: { enabled: true },
      sources: { enabled: "project-kv" },
    })
    declarative = {}
    expect(await store.getEffectiveOverrideDetail(scope, "claude-acp")).toMatchObject({
      override: {},
      sources: { enabled: "default" },
    })

    // 2. Global scope: stamp enabled: true against optIn: false in active project, verify sibling gets it,
    //    then remove optIn in active project -> active project drops enabled while sibling retains global-kv.
    declarative = { optIn: false }
    await store.setEnabled({ kind: "global" }, "github-copilot", true)
    expect(await store.getEffectiveOverrideDetail(scope, "github-copilot")).toMatchObject({
      override: { enabled: true },
      sources: { enabled: "global-kv" },
    })
    const siblingStore = newStore(storage, siblingDir, () => ({}))
    expect(await siblingStore.getEffectiveOverrideDetail(siblingScope, "github-copilot")).toMatchObject({
      override: { enabled: true },
      sources: { enabled: "global-kv" },
    })

    declarative = {}
    expect(await store.getEffectiveOverrideDetail(scope, "github-copilot")).toMatchObject({
      override: {},
      sources: { enabled: "default" },
    })
    expect(await siblingStore.getEffectiveOverrideDetail(siblingScope, "github-copilot")).toMatchObject({
      override: { enabled: true },
      sources: { enabled: "global-kv" },
    })
  })

  test("Pass-2 High #3 (H2): parseOverrideDocumentSliceStrict rejects invalid declarativeFingerprints formats on recognized fields", () => {
    const validSha = "a".repeat(64)
    expect(
      parseOverrideDocumentSliceStrict({
        overrides: { "claude-acp": { enabled: false } },
        declarativeFingerprints: { "claude-acp": { enabled: validSha } },
      }).kind,
    ).toBe("ok")

    for (const badFp of ["bad", "", "A".repeat(64), "a".repeat(63), "a".repeat(65), `sha256:${validSha}`, "g".repeat(64)]) {
      expect(
        parseOverrideDocumentSliceStrict({
          overrides: { "claude-acp": { enabled: false } },
          declarativeFingerprints: { "claude-acp": { enabled: badFp } },
        }).kind,
        `declarativeFingerprints.enabled=${JSON.stringify(badFp)}`,
      ).toBe("invalid")

      expect(
        parseOverrideDocumentSliceStrict({
          overrides: { devin: { binaryPath: "/bin/devin" } },
          projectDeclarativeFingerprints: {
            projA: { devin: { binaryPath: badFp } },
          },
        }).kind,
        `projectDeclarativeFingerprints.binaryPath=${JSON.stringify(badFp)}`,
      ).toBe("invalid")
    }
  })
})

describe("server precedence integration", () => {
  const invokeRpc = async (host: ReturnType<typeof pluginHostDouble>, method: keyof typeof STEWARD_PROVIDER_RPC.methods, input: unknown): Promise<unknown> => {
    const spec = STEWARD_PROVIDER_RPC.methods[method]
    const validatedInput = await spec.input["~standard"].validate(input)
    if ("issues" in validatedInput && validatedInput.issues !== undefined) throw new Error(validatedInput.issues[0]?.message)
    const reg = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)
    const handler = reg?.handlers[method]
    if (handler === undefined) throw new Error(`missing ${method}`)
    const rawOutput = await handler("value" in validatedInput ? validatedInput.value : input, {
      signal: new AbortController().signal,
      error: (code: string, message: string) => { throw new Error(`${code}: ${message}`) },
    })
    const validatedOutput = await spec.output["~standard"].validate(rawOutput)
    if ("issues" in validatedOutput && validatedOutput.issues !== undefined) throw new Error(validatedOutput.issues[0]?.message)
    return "value" in validatedOutput ? validatedOutput.value : rawOutput
  }

  const isWin = isWindowsPlatform(resolveCrossOsEnv().platform)
  const writeBin = (dir: string, name: string, version: string): string => {
    const file = join(dir, isWin ? `${name}.cmd` : name)
    writeFileSync(
      file,
      isWin
        ? `@echo off\r\nif "%~1"=="--version" (\r\n  echo copilot ${version}\r\n  exit /b 0\r\n)\r\n`
        : `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 'copilot ${version}'; exit 0; fi\n`,
    )
    if (!isWin) chmodSync(file, 0o755)
    return file
  }

  test("declarative bin supersedes legacy KV, live edits apply immediately, and other scopes do not leak project KV", async () => {
    const dir = makeDir("precedence-server-")
    const otherDir = makeDir("precedence-server-other-")
    const oldBin = writeBin(dir, "copilot-old", "1.0.0")
    const newBin = writeBin(dir, "copilot-new", "2.0.0")
    const autoDir = join(dir, "auto-bin")
    mkdirSync(autoDir, { recursive: true })
    writeBin(autoDir, "copilot", "0.9.0")
    const storage = hostStorage()
    const scope = projectScope(dir)
    const legacy = newStore(storage, dir)
    await legacy.setBinaryPath(scope, "github-copilot", oldBin)

    const host = pluginHostDouble({
      storage,
      directory: dir,
      options: { harnesses: { "github-copilot": { bin: newBin, bridge: false } } },
    })
    const previousDiscovery = process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
    const previousPath = process.env["PATH"]
    process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = "0"
    process.env["PATH"] = previousPath ? `${autoDir}${delimiter}${previousPath}` : autoDir
    let dispose: (() => Promise<void>) | undefined
    try {
      dispose = await setupDelegation(host.context)
      const list = async (query: unknown) => {
        const result = await invokeRpc(host, "providers.list", query)
        return providerRows(result).find(row => row.harnessId === "github-copilot")
      }
      const project = await list({ scope })
      expect(project).toMatchObject({
        binaryPath: null,
        declarativeBinaryPath: newBin,
        bridgeMode: false,
        version: "2.0.0",
        configSources: {
          enabled: "default",
          binaryPath: "declarative",
          bridgeMode: "declarative",
        },
      })
      expect(String(project?.detectedBinaryPath ?? "")).toContain("copilot")
      const global = await list({ scope: { kind: "global" } })
      expect(global?.bridgeMode).toBe(true)
      expect(global?.version).toBe("0.9.0")
      expect(global?.declarativeBinaryPath).toBeUndefined()
      expect(global?.configSources).toEqual({
        enabled: "default",
        binaryPath: "default",
        bridgeMode: "default",
      })
      const other = await list({ scope: projectScope(otherDir) })
      expect(other?.bridgeMode).toBe(true)
      expect(other?.version).toBe("0.9.0")
      expect(other?.declarativeBinaryPath).toBeUndefined()
      expect(other?.configSources).toEqual({
        enabled: "default",
        binaryPath: "default",
        bridgeMode: "default",
      })

      await invokeRpc(host, "providers.setBinaryPath", { scope, harnessId: "github-copilot", binaryPath: oldBin })
      expect(await list({ scope })).toMatchObject({
        binaryPath: oldBin,
        version: "1.0.0",
        configSources: { binaryPath: "project-kv" },
      })
      expect((await list({ scope }))?.declarativeBinaryPath).toBeUndefined()
      await invokeRpc(host, "providers.setBinaryPath", { scope, harnessId: "github-copilot", binaryPath: null })
      expect(await list({ scope })).toMatchObject({
        binaryPath: null,
        version: "0.9.0",
        configSources: { binaryPath: "project-kv" },
      })

      await invokeRpc(host, "providers.setEnabled", { scope, harnessId: "github-copilot", enabled: false })
      expect((await list({ scope }))?.enabled).toBe(false)
      await invokeRpc(host, "providers.setEnabled", { scope, harnessId: "github-copilot", enabled: true })
      expect((await list({ scope }))?.enabled).toBe(true)
    } finally {
      if (previousDiscovery === undefined) delete process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
      else process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = previousDiscovery
      if (previousPath === undefined) delete process.env["PATH"]
      else process.env["PATH"] = previousPath
      await dispose?.()
    }
  })

  test("RPC summary exposes declarative source only through effective values", async () => {
    const dir = makeDir("precedence-rpc-")
    const bin = writeBin(dir, "copilot-bin", "3.0.0")
    const storage = hostStorage()
    const osEnv = resolveCrossOsEnv({ env: { HOME: dir, XDG_DATA_HOME: dir }, homedir: dir })
    const settingsStore = newStore(storage, dir, () => ({ binaryPath: bin }))
    const host = pluginHostDouble({ storage, directory: dir })
    const oauth = createOAuthIntegrationController({
      profiles: [githubCopilotProfile],
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      resolveBinary: () => bin,
      onAuthChanged: async () => {},
    })
    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "precedence",
      cwd: dir,
      profiles: [githubCopilotProfile],
      settingsStore,
      oauth,
      storage,
      acpBinary: { "github-copilot": { path: bin, version: "3.0.0", source: "options" } },
      resolveBinaryFor: () => ({ path: bin, version: "3.0.0", source: "options" }),
      resolveDetectedFor: () => null,
      resolveBridgeFor: (_profile, override) => override ?? true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
    })
    try {
      const result = await invokeRpc(host, "providers.list", { scope: projectScope(dir) })
      const row = providerRows(result).find(entry => entry.harnessId === "github-copilot")
      expect(row).toMatchObject({
        binaryPath: null,
        declarativeBinaryPath: bin,
        version: "3.0.0",
        configSources: {
          enabled: "default",
          binaryPath: "declarative",
          bridgeMode: "default",
        },
      })
    } finally {
      await reg.dispose()
      await oauth.dispose()
    }
  })

  test("declarative binary probes its own version even when active acpBinary marks packageRunnerFallback and never leaks to siblings", async () => {
    const dir = makeDir("precedence-decl-fallback-")
    const otherDir = makeDir("precedence-decl-fallback-other-")
    const declBin = writeBin(dir, "copilot-decl", "4.2.0")
    const runnerBin = writeBin(dir, "copilot-runner", "9.9.9")
    const storage = hostStorage()
    const osEnv = resolveCrossOsEnv({ env: { HOME: dir, XDG_DATA_HOME: dir }, homedir: dir })
    const settingsStore = newStore(storage, dir, () => ({ binaryPath: declBin }))
    const host = pluginHostDouble({ storage, directory: dir })
    const oauth = createOAuthIntegrationController({
      profiles: [githubCopilotProfile],
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      resolveBinary: () => declBin,
      onAuthChanged: async () => {},
    })
    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "fallback-check",
      cwd: dir,
      profiles: [githubCopilotProfile],
      settingsStore,
      oauth,
      storage,
      acpBinary: { "github-copilot": { path: runnerBin, version: null, source: "path", packageRunnerFallback: true } },
      resolveBinaryFor: () => ({ path: runnerBin, version: null, source: "path", packageRunnerFallback: true }),
      resolveDetectedFor: () => null,
      resolveBridgeFor: (_profile, override) => override ?? true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
    })
    try {
      const projectResult = await invokeRpc(host, "providers.list", { scope: projectScope(dir) })
      const projectRow = providerRows(projectResult).find(entry => entry.harnessId === "github-copilot")
      expect(projectRow).toMatchObject({
        binaryPath: null,
        declarativeBinaryPath: declBin,
        version: "4.2.0",
        configSources: { binaryPath: "declarative" },
      })

      const globalResult = await invokeRpc(host, "providers.list", { scope: { kind: "global" } })
      const globalRow = providerRows(globalResult).find(entry => entry.harnessId === "github-copilot")
      expect(globalRow?.declarativeBinaryPath).toBeUndefined()
      expect(globalRow?.version).toBeNull()
      expect(globalRow).toMatchObject({ configSources: { binaryPath: "default" } })

      const siblingResult = await invokeRpc(host, "providers.list", { scope: projectScope(otherDir) })
      const siblingRow = providerRows(siblingResult).find(entry => entry.harnessId === "github-copilot")
      expect(siblingRow?.declarativeBinaryPath).toBeUndefined()
      expect(siblingRow?.version).toBeNull()
    } finally {
      await reg.dispose()
      await oauth.dispose()
    }
  })
})
