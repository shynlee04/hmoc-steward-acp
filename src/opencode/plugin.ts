import { resolveCrossOsEnv } from "../cross-os-platform"
import {
  CANONICAL_HARNESS_ADAPTERS,
  canonicalSessionOpenerFor as registrySessionOpenerFor,
} from "../harnesses/registry"
import { createForeignPermissionMediator, foreignAskRegistryFor } from "./foreign-permission"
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
}) => {
  const platform = resolveCrossOsEnv().platform
  const mediator = createForeignPermissionMediator({
    cwd: ctx.location.directory,
    platform,
    registry: foreignAskRegistryFor(ctx.location.directory),
  })
  return createHostCapabilities(ctx, {
    createPermissionBridge: (port) => ({
      ...createHostPermissionBridge(port),
      stage: mediator.stage,
      unstage: mediator.unstage,
      evaluateWitnessed: mediator.evaluateWitnessed,
    }),
    createForeignPermissionMediator: () => mediator,
    resolveEndpoint: () => resolveHostApiEndpoint(),
    workspace: { cwd: ctx.location.directory, platform },
  })
}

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
