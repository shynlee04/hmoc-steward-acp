import type { Plugin } from "@opencode/plugin"
import {
  createForeignPermissionMediator,
  foreignAskRegistryFor,
  type ForeignPermissionMediator,
} from "./foreign-permission"
import { createHostFormBridge, type HostFormBridge, type SessionFormDomain } from "./form-bridge"
import { createWorkspaceGuard, type WorkspaceGuard, type WorkspaceGuardInput } from "./workspace-guard"

type PermissionAssert = Plugin.Context["permission"]["assert"]
type PermissionReply = Plugin.Context["permission"]["reply"]
type PermissionList = Plugin.Context["permission"]["list"]

type HostCapabilityContext = {
  readonly permission?: Partial<Pick<Plugin.Context["permission"], "assert" | "reply" | "list" | "hook">>
  readonly session?: { readonly form?: SessionFormDomain }
}

type HostCapabilityDeps<Bridge, Endpoint> = {
  readonly createPermissionBridge: (port: {
    readonly assert: PermissionAssert
    readonly reply?: PermissionReply
    readonly list?: PermissionList
  }) => Bridge
  readonly createForeignPermissionMediator?: () => ForeignPermissionMediator
  readonly resolveEndpoint: () => Promise<Endpoint | undefined>
  readonly workspace: WorkspaceGuardInput
}

type EndpointCapability<Endpoint> =
  | { readonly kind: "available"; readonly endpoint: Endpoint }
  | { readonly kind: "unavailable"; readonly reason: "endpoint-unresolved" | "endpoint-resolution-failed" }

type HostCapabilities<Bridge, Endpoint> =
  | { readonly kind: "refused"; readonly missingContract: "permission.assert" | "permission.hook" }
  | {
      readonly kind: "admitted"
      readonly permissionBridge: Bridge
      readonly foreignPermissionMediator: ForeignPermissionMediator
      readonly formBridge?: HostFormBridge
      readonly resolveEndpoint: () => Promise<EndpointCapability<Endpoint>>
      readonly workspaceGuard: WorkspaceGuard
    }

export function createHostCapabilities<Bridge extends object, Endpoint extends object>(
  ctx: HostCapabilityContext,
  deps: HostCapabilityDeps<Bridge, Endpoint>,
): HostCapabilities<Bridge, Endpoint> {
  const permission = ctx.permission
  const assert = permission?.assert
  if (typeof assert !== "function") return { kind: "refused", missingContract: "permission.assert" }
  // Forced asks are enforced only by the evaluate hook rewrite; a host
  // without it cannot honor ask-first guarantees, so refuse admission.
  if (typeof permission?.hook !== "function") return { kind: "refused", missingContract: "permission.hook" }
  const reply = typeof permission?.reply === "function" ? permission.reply.bind(permission) : undefined
  const list = typeof permission?.list === "function" ? permission.list.bind(permission) : undefined
  const formBridge = createHostFormBridge(ctx.session)

  return {
    kind: "admitted",
    permissionBridge: deps.createPermissionBridge({
      assert: assert.bind(permission),
      ...(reply === undefined ? {} : { reply }),
      ...(list === undefined ? {} : { list }),
    }),
    foreignPermissionMediator:
      deps.createForeignPermissionMediator?.() ??
      createForeignPermissionMediator({
        cwd: deps.workspace.cwd,
        platform: deps.workspace.platform,
        registry: foreignAskRegistryFor(deps.workspace.cwd),
      }),
    ...(formBridge === undefined ? {} : { formBridge }),
    resolveEndpoint: async () => {
      try {
        const endpoint = await deps.resolveEndpoint()
        return endpoint === undefined
          ? { kind: "unavailable", reason: "endpoint-unresolved" }
          : { kind: "available", endpoint }
      } catch {
        return { kind: "unavailable", reason: "endpoint-resolution-failed" }
      }
    },
    workspaceGuard: createWorkspaceGuard(deps.workspace),
  }
}
