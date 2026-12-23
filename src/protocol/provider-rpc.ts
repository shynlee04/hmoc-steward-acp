import { Rpc } from "@opencode/plugin/rpc"
import type { StandardSchemaV1 } from "@standard-schema/spec"

const STEWARD_PROVIDER_RPC_ID = "hmoc-steward.providers"

export type ProviderScope = { readonly kind: "global" } | { readonly kind: "project"; readonly directory: string }
export type ProviderEnvScope = { readonly kind: "harness"; readonly harnessId: string } | { readonly kind: "shared-global" }
export type ProviderAuthKind = "oauth-personal" | "oauth-browser" | "api-key" | "command" | "external"
export type ProviderBridgeMode = boolean | "same-provider" | "same-provider-auto"
export type ProviderConfigSource = "declarative" | "project-kv" | "global-kv" | "default"
export type ProviderConfigSources = { readonly enabled: ProviderConfigSource; readonly binaryPath: ProviderConfigSource; readonly bridgeMode: ProviderConfigSource; readonly runtimeVariant: ProviderConfigSource }

export type ProviderEnvEntryView = {
  readonly key: string
  readonly scope: ProviderEnvScope
  readonly value: string | null
  readonly isSecret: boolean
  readonly hasValue: boolean
  readonly updatedAt?: string
}

export type ProviderAccountView = {
  readonly accountId: string
  readonly label: string
  readonly active: boolean
  readonly recordedAt: string
  readonly ownership: "opencode-connect" | "steward-local"
  readonly authStatus?: "verified" | "pending-login" | "auth-failed"
}

export type ProviderUpdateState = {
  readonly status: "idle" | "checking" | "available" | "updating" | "error"
  readonly availableVersion?: string
  readonly lastCheckedAt?: string
  readonly message?: string
}

export type ProviderDiscoveryOutcome = "observed" | "no-catalog" | "auth-required" | "launch-unresolved" | "timeout" | "failed"

export type ProviderDiscoveryView = { readonly outcome: ProviderDiscoveryOutcome; readonly attemptedAt: string; readonly observedAt?: string; readonly detail?: string }

export type ProviderRuntimeCapabilities = { readonly canAddHarness: boolean; readonly canApplyUpdate: boolean; readonly canUpdateFromSource: boolean }

export type ProviderSummaryView = {
  readonly harnessId: string
  readonly providerId: string
  readonly displayName: string
  readonly version: string | null
  readonly enabled: boolean
  readonly binaryPath: string | null
  readonly declarativeBinaryPath?: string | null
  readonly detectedBinaryPath: string | null
  readonly bridgeMode: ProviderBridgeMode
  readonly configSources?: ProviderConfigSources
  readonly authKind: ProviderAuthKind
  readonly authStatus: "signed-in" | "signed-out" | "unknown" | "external"
  readonly accounts: readonly ProviderAccountView[]
  readonly env: readonly ProviderEnvEntryView[]
  readonly updateState: ProviderUpdateState
  readonly discovery?: ProviderDiscoveryView
  readonly source?: "builtin" | "registry" | "local"
  readonly runtimeVariant?: "cli" | "language-server"
  readonly canApplyUpdate?: boolean
  readonly canUpdateFromSource?: boolean
}

export type ProviderPermissionDenyView = {
  readonly id: string
  readonly harnessId: string
  readonly projectRoot: string
  readonly accountId: string
  readonly action: string
  readonly resource: string
  readonly createdAt: string
  readonly updatedAt: string
}

export type ProvidersChangedEvent = {
  readonly scope: ProviderScope
  readonly harnessId?: string
  readonly reason: "settings" | "auth" | "env" | "update" | "added" | "permissions"
}

export type ProviderRpcErrorData = { readonly code: string; readonly harnessId?: string }

type Res<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }
const ok = <T>(value: T): Res<T> => ({ ok: true, value })
const fail = <T>(message: string): Res<T> => ({ ok: false, message })
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const reqStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined)
const optStr = (r: Record<string, unknown>, k: string): string | undefined => (typeof r[k] === "string" ? r[k] : undefined)
const nullOrStr = (v: unknown): string | null | undefined => (v === null ? null : typeof v === "string" ? v : undefined)
const schema = <T>(parse: (v: unknown) => Res<T>): StandardSchemaV1<T, T> => ({
  "~standard": { version: 1, vendor: "hmoc-steward", validate: (v) => { const r = parse(v); return r.ok ? { value: r.value } : { issues: [{ message: r.message }] } } },
})
const recSchema = <T>(parse: (r: Record<string, unknown>) => Res<T>): StandardSchemaV1<T, T> =>
  schema((v) => (isRec(v) ? parse(v) : fail("expected object")))

const parseArray = <T>(raw: unknown, item: (v: unknown) => Res<T>, label: string): Res<readonly T[]> => {
  if (!Array.isArray(raw)) return fail(`${label} must be an array`)
  const out: T[] = []
  for (const el of raw) {
    const r = item(el)
    if (!r.ok) return r
    out.push(r.value)
  }
  return ok(out)
}

const parseScope = (v: unknown): Res<ProviderScope> => {
  if (!isRec(v)) return fail("scope must be object")
  if (v.kind === "global") return ok({ kind: "global" })
  const directory = v.kind === "project" ? reqStr(v.directory) : undefined
  return directory ? ok({ kind: "project", directory }) : fail("invalid scope")
}

const parseEnvScope = (v: unknown): Res<ProviderEnvScope> => {
  if (!isRec(v)) return fail("envScope must be object")
  if (v.kind === "shared-global") return ok({ kind: "shared-global" })
  const harnessId = v.kind === "harness" ? reqStr(v.harnessId) : undefined
  return harnessId ? ok({ kind: "harness", harnessId }) : fail("invalid envScope")
}

const parseBridge = (v: unknown): Res<ProviderBridgeMode> =>
  typeof v === "boolean" || v === "same-provider" || v === "same-provider-auto" ? ok(v) : fail("invalid bridgeMode")

const parseEnvEntry = (v: unknown): Res<ProviderEnvEntryView> => {
  if (!isRec(v) || typeof v.isSecret !== "boolean" || typeof v.hasValue !== "boolean") return fail("invalid env entry")
  const key = reqStr(v.key), scope = parseEnvScope(v.scope), value = nullOrStr(v.value), updatedAt = optStr(v, "updatedAt")
  if (!key || !scope.ok || value === undefined || (v.isSecret && value !== null)) return fail("invalid env entry")
  return ok({ key, scope: scope.value, value, isSecret: v.isSecret, hasValue: v.hasValue, ...(updatedAt === undefined ? {} : { updatedAt }) })
}

const parseOwnership = (v: unknown): Res<"opencode-connect" | "steward-local"> =>
  v === undefined
    ? ok("steward-local")
    : v === "opencode-connect" || v === "steward-local"
      ? ok(v)
      : fail("invalid ownership")

const parseAccount = (v: unknown): Res<ProviderAccountView> => {
  if (!isRec(v) || typeof v.active !== "boolean") return fail("invalid account")
  const accountId = reqStr(v.accountId), label = reqStr(v.label), recordedAt = reqStr(v.recordedAt)
  const ownership = parseOwnership(v.ownership)
  const rawStatus = v.authStatus
  const authStatus =
    rawStatus === undefined ? undefined
    : rawStatus === "verified" || rawStatus === "pending-login" || rawStatus === "auth-failed" ? rawStatus
    : null
  if (!accountId || !label || !recordedAt || !ownership.ok || authStatus === null) return fail("invalid account")
  return ok({
    accountId, label, active: v.active, recordedAt, ownership: ownership.value,
    ...(authStatus === undefined ? {} : { authStatus }),
  })
}

const parseUpdateState = (v: unknown): Res<ProviderUpdateState> => {
  if (!isRec(v)) return fail("invalid updateState")
  const s = v.status
  if (s !== "idle" && s !== "checking" && s !== "available" && s !== "updating" && s !== "error") return fail("invalid update status")
  const availableVersion = optStr(v, "availableVersion"), lastCheckedAt = optStr(v, "lastCheckedAt"), message = optStr(v, "message")
  return ok({
    status: s, ...(availableVersion === undefined ? {} : { availableVersion }),
    ...(lastCheckedAt === undefined ? {} : { lastCheckedAt }), ...(message === undefined ? {} : { message }),
  })
}

const parseDiscoveryView = (v: unknown): Res<ProviderDiscoveryView> => {
  if (!isRec(v)) return fail("invalid discovery")
  const o = v.outcome
  const outcome: ProviderDiscoveryOutcome | undefined =
    o === "observed" || o === "no-catalog" || o === "auth-required" || o === "launch-unresolved" || o === "timeout" || o === "failed" ? o : undefined
  const attemptedAt = reqStr(v.attemptedAt)
  if (!outcome || !attemptedAt) return fail("invalid discovery")
  const observedAt = optStr(v, "observedAt"), detail = optStr(v, "detail")
  return ok({ outcome, attemptedAt, ...(observedAt === undefined ? {} : { observedAt }), ...(detail === undefined ? {} : { detail }) })
}

const parsePermissionDeny = (v: unknown): Res<ProviderPermissionDenyView> => {
  if (!isRec(v)) return fail("invalid permission deny")
  const id = reqStr(v.id), harnessId = reqStr(v.harnessId), projectRoot = reqStr(v.projectRoot)
  const accountId = reqStr(v.accountId), action = reqStr(v.action), resource = reqStr(v.resource)
  const createdAt = reqStr(v.createdAt), updatedAt = reqStr(v.updatedAt)
  return id && harnessId && projectRoot && accountId && action && resource && createdAt && updatedAt
    ? ok({ id, harnessId, projectRoot, accountId, action, resource, createdAt, updatedAt })
    : fail("invalid permission deny")
}

const denyFilterSchema = recSchema<{ readonly scope?: ProviderScope; readonly projectRoot?: string; readonly accountId?: string; readonly harnessId?: string }>((r) => {
  const scope = r.scope === undefined ? undefined : parseScope(r.scope)
  if (scope !== undefined && !scope.ok) return scope
  const projectRoot = optStr(r, "projectRoot"), accountId = optStr(r, "accountId"), harnessId = optStr(r, "harnessId")
  return ok({
    ...(scope === undefined ? {} : { scope: scope.value }),
    ...(projectRoot === undefined ? {} : { projectRoot }),
    ...(accountId === undefined ? {} : { accountId }),
    ...(harnessId === undefined ? {} : { harnessId }),
  })
})

const parseCapabilities = (v: unknown): Res<ProviderRuntimeCapabilities> =>
  isRec(v) && typeof v.canAddHarness === "boolean" && typeof v.canApplyUpdate === "boolean" && typeof v.canUpdateFromSource === "boolean"
    ? ok({ canAddHarness: v.canAddHarness, canApplyUpdate: v.canApplyUpdate, canUpdateFromSource: v.canUpdateFromSource })
    : fail("invalid capabilities")

const parseConfigSource = (v: unknown): ProviderConfigSource | undefined =>
  v === "declarative" || v === "project-kv" || v === "global-kv" || v === "default" ? v : undefined

const parseConfigSources = (v: unknown): Res<ProviderConfigSources> => {
  if (!isRec(v)) return fail("invalid configSources")
  const enabled = parseConfigSource(v.enabled), binaryPath = parseConfigSource(v.binaryPath)
  const bridgeMode = parseConfigSource(v.bridgeMode), runtimeVariant = parseConfigSource(v.runtimeVariant)
  return enabled && binaryPath && bridgeMode && runtimeVariant
    ? ok({ enabled, binaryPath, bridgeMode, runtimeVariant })
    : fail("invalid configSources")
}

const parseSummary = (v: unknown): Res<ProviderSummaryView> => {
  if (!isRec(v) || typeof v.enabled !== "boolean") return fail("invalid provider summary")
  const harnessId = reqStr(v.harnessId), providerId = reqStr(v.providerId), displayName = reqStr(v.displayName)
  const version = nullOrStr(v.version), binaryPath = nullOrStr(v.binaryPath), detectedBinaryPath = nullOrStr(v.detectedBinaryPath)
  const declarativeBinaryPath = v.declarativeBinaryPath === undefined ? undefined : nullOrStr(v.declarativeBinaryPath)
  const bridge = parseBridge(v.bridgeMode), updateState = parseUpdateState(v.updateState)
  const ak = v.authKind
  const authKind: ProviderAuthKind | undefined = ak === "oauth-personal" || ak === "oauth-browser" || ak === "api-key" || ak === "command" || ak === "external" ? ak : undefined
  const as = v.authStatus
  const authStatus: ProviderSummaryView["authStatus"] | undefined = as === "signed-in" || as === "signed-out" || as === "unknown" || as === "external" ? as : undefined
  const accounts = parseArray(v.accounts, parseAccount, "accounts"), env = parseArray(v.env, parseEnvEntry, "env")
  const discovery = v.discovery === undefined ? undefined : parseDiscoveryView(v.discovery)
  const configSources = v.configSources === undefined ? undefined : parseConfigSources(v.configSources)
  if (discovery !== undefined && !discovery.ok) return discovery
  if (configSources !== undefined && !configSources.ok) return configSources
  if (v.declarativeBinaryPath !== undefined && declarativeBinaryPath === undefined) return fail("invalid declarativeBinaryPath")
  if (!harnessId || !providerId || !displayName || version === undefined || binaryPath === undefined || detectedBinaryPath === undefined || !bridge.ok || !updateState.ok || !authKind || !authStatus || !accounts.ok || !env.ok) {
    return fail("invalid provider summary")
  }
  const source = v.source === "builtin" || v.source === "registry" || v.source === "local" ? v.source : undefined
  const runtimeVariant = v.runtimeVariant === "cli" || v.runtimeVariant === "language-server" ? v.runtimeVariant : undefined
  if ((v.canApplyUpdate !== undefined && typeof v.canApplyUpdate !== "boolean") || (v.canUpdateFromSource !== undefined && typeof v.canUpdateFromSource !== "boolean")) {
    return fail("invalid provider summary")
  }
  return ok({
    harnessId, providerId, displayName, version, enabled: v.enabled, binaryPath, detectedBinaryPath,
    bridgeMode: bridge.value, authKind, authStatus, accounts: accounts.value, env: env.value, updateState: updateState.value,
    ...(declarativeBinaryPath === undefined ? {} : { declarativeBinaryPath }),
    ...(configSources === undefined ? {} : { configSources: configSources.value }),
    ...(discovery === undefined ? {} : { discovery: discovery.value }),
    ...(source === undefined ? {} : { source }), ...(runtimeVariant === undefined ? {} : { runtimeVariant }),
    ...(typeof v.canApplyUpdate === "boolean" ? { canApplyUpdate: v.canApplyUpdate } : {}),
    ...(typeof v.canUpdateFromSource === "boolean" ? { canUpdateFromSource: v.canUpdateFromSource } : {}),
  })
}

const errors = {
  rejected: schema<ProviderRpcErrorData | undefined>((v) => {
    if (v === undefined) return ok(undefined)
    if (!isRec(v)) return fail("invalid error data")
    const code = reqStr(v.code), harnessId = optStr(v, "harnessId")
    return code ? ok({ code, ...(harnessId === undefined ? {} : { harnessId }) }) : fail("error data requires code")
  }),
} as const

const providerOut = recSchema<{ readonly provider: ProviderSummaryView }>((r) => {
  const p = parseSummary(r.provider)
  return p.ok ? ok({ provider: p.value }) : p
})

const harnessOptInput = recSchema<{ readonly harnessId: string; readonly attemptId?: string }>((r) => {
  const harnessId = reqStr(r.harnessId), attemptId = optStr(r, "attemptId")
  return harnessId ? ok({ harnessId, ...(attemptId === undefined ? {} : { attemptId }) }) : fail("harnessId required")
})

export const STEWARD_PROVIDER_RPC = Rpc.define({
  id: STEWARD_PROVIDER_RPC_ID,
  methods: {
    "providers.list": {
      input: recSchema<{ readonly scope: ProviderScope }>((r) => {
        const s = parseScope(r.scope)
        return s.ok ? ok({ scope: s.value }) : s
      }),
      output: recSchema<{ readonly hostLabel: string; readonly lastCheckedAt: string | null; readonly providers: readonly ProviderSummaryView[]; readonly capabilities?: ProviderRuntimeCapabilities }>((r) => {
        const lastCheckedAt = nullOrStr(r.lastCheckedAt), providers = parseArray(r.providers, parseSummary, "providers")
        const capabilities = r.capabilities === undefined ? undefined : parseCapabilities(r.capabilities)
        if (capabilities !== undefined && !capabilities.ok) return capabilities
        return typeof r.hostLabel === "string" && lastCheckedAt !== undefined && providers.ok
          ? ok({ hostLabel: r.hostLabel, lastCheckedAt, providers: providers.value, ...(capabilities === undefined ? {} : { capabilities: capabilities.value }) })
          : fail("invalid list output")
      }),
      errors,
    },
    "providers.setEnabled": {
      input: recSchema<{ readonly scope: ProviderScope; readonly harnessId: string; readonly enabled: boolean }>((r) => {
        const s = parseScope(r.scope), harnessId = reqStr(r.harnessId)
        return s.ok && harnessId && typeof r.enabled === "boolean" ? ok({ scope: s.value, harnessId, enabled: r.enabled }) : fail("invalid setEnabled input")
      }),
      output: providerOut, errors,
    },
    "providers.setBinaryPath": {
      input: recSchema<{ readonly scope: ProviderScope; readonly harnessId: string; readonly binaryPath: string | null }>((r) => {
        const s = parseScope(r.scope), harnessId = reqStr(r.harnessId), binaryPath = nullOrStr(r.binaryPath)
        return s.ok && harnessId && binaryPath !== undefined ? ok({ scope: s.value, harnessId, binaryPath }) : fail("invalid setBinaryPath input")
      }),
      output: providerOut, errors,
    },
    "providers.setBridgeMode": {
      input: recSchema<{ readonly scope: ProviderScope; readonly harnessId: string; readonly bridge: ProviderBridgeMode }>((r) => {
        const s = parseScope(r.scope), harnessId = reqStr(r.harnessId), bridge = parseBridge(r.bridge)
        return s.ok && harnessId && bridge.ok ? ok({ scope: s.value, harnessId, bridge: bridge.value }) : fail("invalid setBridgeMode input")
      }),
      output: providerOut, errors,
    },
    "providers.setRuntimeVariant": {
      input: recSchema<{ readonly scope: ProviderScope; readonly harnessId: string; readonly runtimeVariant: "cli" | "language-server" }>((r) => {
        const s = parseScope(r.scope), harnessId = reqStr(r.harnessId), rv = r.runtimeVariant
        return s.ok && harnessId && (rv === "cli" || rv === "language-server")
          ? ok({ scope: s.value, harnessId, runtimeVariant: rv }) : fail("invalid setRuntimeVariant input")
      }),
      output: providerOut, errors,
    },
    "providers.add": {
      input: recSchema<{ readonly scope: ProviderScope; readonly source: "registry"; readonly agentIdOrCommand: string; readonly displayName?: string; readonly sha256?: string }>((r) => {
        const s = parseScope(r.scope), agentIdOrCommand = reqStr(r.agentIdOrCommand), displayName = optStr(r, "displayName"), sha256 = optStr(r, "sha256")
        return r.source === "registry" && s.ok && agentIdOrCommand
          ? ok({ scope: s.value, source: r.source, agentIdOrCommand, ...(displayName === undefined ? {} : { displayName }), ...(sha256 === undefined ? {} : { sha256 }) }) : fail("invalid add input")
      }),
      output: providerOut, errors,
    },
    "providers.checkUpdates": {
      input: recSchema<{ readonly harnessId?: string }>((r) => { const harnessId = optStr(r, "harnessId"); return ok({ ...(harnessId === undefined ? {} : { harnessId }) }) }),
      output: recSchema<{ readonly checkedAt: string; readonly updates: Readonly<Record<string, ProviderUpdateState>> }>((r) => {
        if (typeof r.checkedAt !== "string" || !isRec(r.updates)) return fail("invalid checkUpdates output")
        const updates: Record<string, ProviderUpdateState> = {}
        for (const [k, raw] of Object.entries(r.updates)) { const p = parseUpdateState(raw); if (!p.ok) return p; updates[k] = p.value }
        return ok({ checkedAt: r.checkedAt, updates })
      }),
      errors,
    },
    "providers.update": {
      input: recSchema<{ readonly harnessId: string; readonly fromSource?: boolean }>((r) => {
        const harnessId = reqStr(r.harnessId)
        return harnessId && (r.fromSource === undefined || typeof r.fromSource === "boolean") ? ok({ harnessId, ...(r.fromSource === undefined ? {} : { fromSource: r.fromSource }) }) : fail("invalid update input")
      }),
      output: recSchema<{ readonly harnessId: string; readonly version: string | null; readonly updateState: ProviderUpdateState }>((r) => {
        const harnessId = reqStr(r.harnessId), version = nullOrStr(r.version), updateState = parseUpdateState(r.updateState)
        return harnessId && version !== undefined && updateState.ok ? ok({ harnessId, version, updateState: updateState.value }) : fail("invalid update output")
      }),
      errors,
    },
    "providers.env.set": {
      input: recSchema<{ readonly scope: ProviderScope; readonly envScope: ProviderEnvScope; readonly key: string; readonly value: string; readonly isSecret: boolean }>((r) => {
        const s = parseScope(r.scope), es = parseEnvScope(r.envScope), key = reqStr(r.key)
        return s.ok && es.ok && key && typeof r.value === "string" && typeof r.isSecret === "boolean" ? ok({ scope: s.value, envScope: es.value, key, value: r.value, isSecret: r.isSecret }) : fail("invalid env.set input")
      }),
      output: recSchema<{ readonly entry: ProviderEnvEntryView }>((r) => { const e = parseEnvEntry(r.entry); return e.ok ? ok({ entry: e.value }) : e }),
      errors,
    },
    "providers.env.remove": {
      input: recSchema<{ readonly scope: ProviderScope; readonly envScope: ProviderEnvScope; readonly key: string }>((r) => {
        const s = parseScope(r.scope), es = parseEnvScope(r.envScope), key = reqStr(r.key)
        return s.ok && es.ok && key ? ok({ scope: s.value, envScope: es.value, key }) : fail("invalid env.remove input")
      }),
      output: recSchema<{ readonly removed: boolean }>((r) => typeof r.removed === "boolean" ? ok({ removed: r.removed }) : fail("invalid env.remove output")),
      errors,
    },
    "providers.auth.start": {
      input: recSchema<{ readonly harnessId: string; readonly methodId?: string; readonly label?: string; readonly apiKey?: string; readonly isolatedProfile?: boolean }>((r) => {
        const harnessId = reqStr(r.harnessId)
        if (!harnessId) return fail("harnessId required")
        const methodId = optStr(r, "methodId"), label = optStr(r, "label"), apiKey = optStr(r, "apiKey")
        if (r.isolatedProfile !== undefined && typeof r.isolatedProfile !== "boolean") return fail("invalid isolatedProfile")
        return ok({
          harnessId,
          ...(methodId === undefined ? {} : { methodId }),
          ...(label === undefined ? {} : { label }),
          ...(apiKey === undefined ? {} : { apiKey }),
          ...(r.isolatedProfile === undefined ? {} : { isolatedProfile: r.isolatedProfile }),
        })
      }),
      output: recSchema<{
        readonly attemptId: string
        readonly harnessId: string
        readonly mode: "auto" | "code" | "command" | "key" | "external"
        readonly status: "pending" | "signed-in"
        readonly url?: string
        readonly instructions?: string
        readonly command?: readonly string[]
        readonly copyCommand?: string
        readonly account?: ProviderAccountView
      }>((r) => {
        const attemptId = reqStr(r.attemptId), harnessId = reqStr(r.harnessId), m = r.mode, st = r.status
        if (!attemptId || !harnessId || (m !== "auto" && m !== "code" && m !== "command" && m !== "key" && m !== "external") || (st !== "pending" && st !== "signed-in")) {
          return fail("invalid auth.start output")
        }
        const url = optStr(r, "url"), instructions = optStr(r, "instructions"), copyCommand = optStr(r, "copyCommand")
        const command = Array.isArray(r.command) && r.command.every((c) => typeof c === "string") ? r.command : undefined
        const account = r.account === undefined ? undefined : parseAccount(r.account)
        if (account !== undefined && !account.ok) return account
        return ok({
          attemptId, harnessId, mode: m, status: st,
          ...(url === undefined ? {} : { url }),
          ...(instructions === undefined ? {} : { instructions }),
          ...(command === undefined ? {} : { command }),
          ...(copyCommand === undefined ? {} : { copyCommand }),
          ...(account === undefined ? {} : { account: account.value }),
        })
      }),
      errors,
    },
    "providers.auth.complete": {
      input: recSchema<{ readonly harnessId: string; readonly attemptId: string; readonly codeOrRedirect?: string }>((r) => {
        const harnessId = reqStr(r.harnessId), attemptId = reqStr(r.attemptId), codeOrRedirect = optStr(r, "codeOrRedirect")
        return harnessId && attemptId ? ok({ harnessId, attemptId, ...(codeOrRedirect === undefined ? {} : { codeOrRedirect }) }) : fail("invalid auth.complete input")
      }),
      output: recSchema<{ readonly harnessId: string; readonly status: "signed-in"; readonly account: ProviderAccountView }>((r) => {
        const harnessId = reqStr(r.harnessId), account = parseAccount(r.account)
        return r.status === "signed-in" && harnessId && account.ok ? ok({ harnessId, status: "signed-in", account: account.value }) : fail("invalid auth.complete output")
      }),
      errors,
    },
    "providers.auth.cancel": {
      input: harnessOptInput,
      output: recSchema<{ readonly harnessId: string; readonly cancelled: boolean }>((r) => {
        const harnessId = reqStr(r.harnessId)
        return harnessId && typeof r.cancelled === "boolean" ? ok({ harnessId, cancelled: r.cancelled }) : fail("invalid auth.cancel output")
      }),
      errors,
    },
    "providers.auth.switchAccount": {
      input: recSchema<{ readonly harnessId: string; readonly accountId: string }>((r) => {
        const harnessId = reqStr(r.harnessId), accountId = reqStr(r.accountId)
        return harnessId && accountId ? ok({ harnessId, accountId }) : fail("invalid switchAccount input")
      }),
      output: recSchema<{ readonly harnessId: string; readonly activeAccount: ProviderAccountView }>((r) => {
        const harnessId = reqStr(r.harnessId), activeAccount = parseAccount(r.activeAccount)
        return harnessId && activeAccount.ok ? ok({ harnessId, activeAccount: activeAccount.value }) : fail("invalid switchAccount output")
      }),
      errors,
    },
    "providers.auth.renameAccount": {
      input: recSchema<{ readonly harnessId: string; readonly accountId: string; readonly label: string }>((r) => {
        const harnessId = reqStr(r.harnessId), accountId = reqStr(r.accountId), label = reqStr(r.label)
        return harnessId && accountId && label ? ok({ harnessId, accountId, label }) : fail("invalid renameAccount input")
      }),
      output: recSchema<{ readonly harnessId: string; readonly account: ProviderAccountView }>((r) => {
        const harnessId = reqStr(r.harnessId), account = parseAccount(r.account)
        return harnessId && account.ok ? ok({ harnessId, account: account.value }) : fail("invalid renameAccount output")
      }),
      errors,
    },
    "providers.auth.logout": {
      input: recSchema<{ readonly harnessId: string; readonly accountId?: string }>((r) => {
        const harnessId = reqStr(r.harnessId), accountId = optStr(r, "accountId")
        return harnessId ? ok({ harnessId, ...(accountId === undefined ? {} : { accountId }) }) : fail("harnessId required")
      }),
      output: recSchema<{ readonly harnessId: string; readonly signedOut: boolean }>((r) => {
        const harnessId = reqStr(r.harnessId)
        return harnessId && typeof r.signedOut === "boolean" ? ok({ harnessId, signedOut: r.signedOut }) : fail("invalid auth.logout output")
      }),
      errors,
    },
    "providers.permissions.listDenies": {
      input: denyFilterSchema,
      output: recSchema<{ readonly denies: readonly ProviderPermissionDenyView[] }>((r) => {
        const denies = parseArray(r.denies, parsePermissionDeny, "denies")
        return denies.ok ? ok({ denies: denies.value }) : denies
      }),
      errors,
    },
    "providers.permissions.clearDeny": {
      input: recSchema<{ readonly id: string }>((r) => {
        const id = reqStr(r.id)
        return id ? ok({ id }) : fail("id required")
      }),
      output: recSchema<{ readonly removed: boolean }>((r) => typeof r.removed === "boolean" ? ok({ removed: r.removed }) : fail("invalid clearDeny output")),
      errors,
    },
    "providers.permissions.clearAllDenies": {
      input: denyFilterSchema,
      output: recSchema<{ readonly removedCount: number }>((r) =>
        typeof r.removedCount === "number" && Number.isInteger(r.removedCount) && r.removedCount >= 0
          ? ok({ removedCount: r.removedCount })
          : fail("invalid clearAllDenies output")),
      errors,
    },
  },
  events: {
    "providers.changed": {
      schema: recSchema<ProvidersChangedEvent>((r) => {
        const scope = parseScope(r.scope), reason = r.reason, harnessId = optStr(r, "harnessId")
        return scope.ok && (reason === "settings" || reason === "auth" || reason === "env" || reason === "update" || reason === "added" || reason === "permissions")
          ? ok({ scope: scope.value, ...(harnessId === undefined ? {} : { harnessId }), reason }) : fail("invalid event")
      }),
    },
  },
})
