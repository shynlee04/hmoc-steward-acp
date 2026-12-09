// REL-24 / REQ-REL-21: one admission boundary for every host the plugin can
// be loaded into — installer-selected or direct package-path. Runtime
// admission is capability-only: `app.version` is diagnostic metadata, never
// parsed or gated, so any host whose required functions are callable runs.
// The declared install interval below belongs to the installer and package
// peers, which stay independent of runtime admission.
export const HOST_MIN_VERSION = "2.1.4"
export const HOST_MAX_MAJOR_EXCLUSIVE = 3
export const HOST_VERSION_RANGE = `>=${HOST_MIN_VERSION} <${HOST_MAX_MAJOR_EXCLUSIVE}`

export interface HostDiagnostic {
  readonly feature: string
  readonly version: string
  readonly missingContract: string
  readonly remedy: string
}

export type HostAdmission =
  | { readonly kind: "admitted"; readonly version: string }
  | { readonly kind: "refused"; readonly diagnostic: HostDiagnostic }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const hasFunction = (ctx: unknown, path: string): boolean => {
  let node: unknown = ctx
  for (const part of path.split(".")) {
    if (!isRecord(node) && typeof node !== "function") return false
    node = Reflect.get(node, part)
  }
  return typeof node === "function"
}

const observedVersion = (ctx: unknown): string => {
  const app = isRecord(ctx) && isRecord(ctx["app"]) ? ctx["app"] : undefined
  const version = app?.["version"]
  return (typeof version === "string" ? version.trim() : "") || "unknown"
}

const contractRemedy = (contract: string) =>
  `Update OpenCode to a release that provides ${contract}.`

export const REQUIRED_SERVER_CONTRACTS = [
  { contract: "tool.hook", present: (ctx: unknown) => hasFunction(ctx, "tool.hook") },
  { contract: "provider.transform", present: (ctx: unknown) => hasFunction(ctx, "provider.transform") },
  { contract: "provider.reload", present: (ctx: unknown) => hasFunction(ctx, "provider.reload") },
  { contract: "agent.transform", present: (ctx: unknown) => hasFunction(ctx, "agent.transform") },
  { contract: "aisdk.hook", present: (ctx: unknown) => hasFunction(ctx, "aisdk.hook") },
  { contract: "session.hook", present: (ctx: unknown) => hasFunction(ctx, "session.hook") },
  { contract: "session.get", present: (ctx: unknown) => hasFunction(ctx, "session.get") },
  { contract: "session.create", present: (ctx: unknown) => hasFunction(ctx, "session.create") },
  { contract: "session.prompt", present: (ctx: unknown) => hasFunction(ctx, "session.prompt") },
  { contract: "permission.assert", present: (ctx: unknown) => hasFunction(ctx, "permission.assert") },
  { contract: "permission.reply", present: (ctx: unknown) => hasFunction(ctx, "permission.reply") },
  { contract: "permission.hook", present: (ctx: unknown) => hasFunction(ctx, "permission.hook") },
  { contract: "storage.get", present: (ctx: unknown) => hasFunction(ctx, "storage.get") },
  { contract: "storage.set", present: (ctx: unknown) => hasFunction(ctx, "storage.set") },
  { contract: "event.subscribe", present: (ctx: unknown) => hasFunction(ctx, "event.subscribe") },
] as const

export type RequiredHostContract = (typeof REQUIRED_SERVER_CONTRACTS)[number]["contract"]

const refuse = (feature: string, version: string, missingContract: string, remedy: string): HostAdmission => ({
  kind: "refused",
  diagnostic: { feature, version, missingContract, remedy },
})

export function admitServerHost(ctx: unknown): HostAdmission {
  const observed = observedVersion(ctx)
  for (const required of REQUIRED_SERVER_CONTRACTS) {
    if (!required.present(ctx)) {
      return refuse("delegation", observed, required.contract, contractRemedy(required.contract))
    }
  }
  return { kind: "admitted", version: observed }
}

export const hostDiagnosticLine = (diagnostic: HostDiagnostic): string => JSON.stringify(diagnostic)

export class HostCompatibilityError extends Error {
  readonly diagnostic: HostDiagnostic

  constructor(diagnostic: HostDiagnostic) {
    super(`host refused — ${hostDiagnosticLine(diagnostic)}`)
    this.name = "HostCompatibilityError"
    this.diagnostic = diagnostic
  }
}
