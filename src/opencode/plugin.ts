import { resolveCrossOsEnv } from "../cross-os-platform"
import {
  CANONICAL_HARNESS_ADAPTERS,
  canonicalSessionOpenerFor as registrySessionOpenerFor,
} from "../harnesses/registry"
import { createHostCapabilities } from "./host-capabilities"
import { createHostPermissionBridge } from "./host-permission"
import { resolveHostApiEndpoint } from "./native-host"
import { createNativeDelegationDriver } from "./provider-adapter"
import type {
  CanonicalHarnessSession,
  NativeDelegationDriver,
  NativeDelegationDriverOptions,
  NativePrepareEngine,
  OpenHarnessSession,
} from "./provider-types"

export { CANONICAL_HARNESS_ADAPTERS }

export const admitOpenCodeHost = (ctx: {
  readonly permission?: Parameters<typeof createHostCapabilities>[0]["permission"]
  readonly session?: Parameters<typeof createHostCapabilities>[0]["session"]
  readonly location: { readonly directory: string }
}) =>
  createHostCapabilities(ctx, {
    createPermissionBridge: createHostPermissionBridge,
    resolveEndpoint: () => resolveHostApiEndpoint(),
    workspace: { cwd: ctx.location.directory, platform: resolveCrossOsEnv().platform },
  })

export const canonicalSessionOpenerFor = (
  harnessId: string,
  prepareEngine?: NativePrepareEngine,
): OpenHarnessSession | undefined => {
  if (prepareEngine === undefined) return undefined
  return registrySessionOpenerFor(harnessId, prepareEngine)
}

export {
  createNativeDelegationDriver,
  type CanonicalHarnessSession,
  type NativeDelegationDriver,
  type NativeDelegationDriverOptions,
  type OpenHarnessSession,
}
