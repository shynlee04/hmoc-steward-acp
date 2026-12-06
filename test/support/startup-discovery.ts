// Test-process isolation for MH-79 startup discovery: a root `plugin.setup`
// must never spawn a real vendor ACP binary merely because the operator's
// machine has one installed or the ambient environment opted in. The preload
// always disables discovery; discovery-specific fixtures opt in explicitly
// through `optInStartupDiscovery` and restore the disabled default afterwards.
export const STARTUP_DISCOVERY_ENV_KEY = "HMOC_STEWARD_STARTUP_DISCOVERY"

process.env[STARTUP_DISCOVERY_ENV_KEY] = "0"

export interface StartupDiscoveryOptIn {
  restore(): void
}

export const optInStartupDiscovery = (): StartupDiscoveryOptIn => {
  const previous = process.env[STARTUP_DISCOVERY_ENV_KEY]
  process.env[STARTUP_DISCOVERY_ENV_KEY] = "1"
  return {
    restore: () => {
      if (previous === undefined) delete process.env[STARTUP_DISCOVERY_ENV_KEY]
      else process.env[STARTUP_DISCOVERY_ENV_KEY] = previous
    },
  }
}
