// The profile-owned engine boundary seam (REQ-CUR-02): one shared
// implementation of the cwd-scoped `session/list` boundary every scoped
// Harness declares as data on its profile, plus the launch-pair wrap the
// delegation server composes whenever a profile declares any boundary.
// A bound-proxy projection of one spawned engine: `session/list` resolves
// its scope in order — caller-supplied `cwd` verbatim, else the bound
// lane workspace, else the profile's named refusal (an unscoped request
// would enumerate the vendor's whole session store). Every other member —
// `newSession`/`loadSession` included — forwards with the real engine as
// receiver so private state stays live.
import type { HarnessEngine } from "./engine-port"
import type { EngineLaunchInput, PreparedEngineLaunch } from "./engine-launch"

export const cwdScopedSessionListBoundary =
  (refusal: string) =>
    <T extends HarnessEngine>(engine: T, workspaceCwd?: string): T =>
      new Proxy(engine, {
        get: (target, property) => {
          if (property === "listSessions") {
            return (callerCwd?: string) => {
              const scope = callerCwd ?? workspaceCwd
              if (scope === undefined) {
                return Promise.reject(new Error(refusal))
              }
              return engine.listSessions(scope)
            }
          }
          const value = Reflect.get(target, property)
          return typeof value === "function"
            ? (...args: readonly unknown[]): unknown => Reflect.apply(value, target, args)
            : value
        },
      })

// The per-profile spawn/prepare hook pair the server composition wraps —
// the declared boundary applies on whichever launch path the driver takes.
// Typed over the foundation launch contract: `EngineLaunchInput` covers the
// driver's spawn input (`launch` and the prepare-only fs-decision fields
// stay optional), so the pair stays structurally assignable to the
// driver's native spawnEngine/prepareEngine fields without this module
// naming them.
export interface EngineBoundaryHookPair {
  readonly spawnEngine: (input: EngineLaunchInput) => Promise<HarnessEngine>
  readonly prepareEngine: (input: EngineLaunchInput) => PreparedEngineLaunch
}

// The boundary rides its generic signature through the wrap so the
// prepared pair's `spawn` keeps the driver's `Promise<Acp>` contract —
// the same type the per-profile hooks preserved before the boundary
// became profile data.
export const engineBoundaryHooks = (
  boundary: <T extends HarnessEngine>(engine: T, workspaceCwd?: string) => T,
  hooks: EngineBoundaryHookPair,
): EngineBoundaryHookPair => ({
  spawnEngine: (input) => hooks.spawnEngine(input).then((engine) => boundary(engine, input.cwd)),
  prepareEngine: (input) => {
    const prepared = hooks.prepareEngine(input)
    return { ...prepared, spawn: () => prepared.spawn().then((engine) => boundary(engine, input.cwd)) }
  },
})

// The delegation server's install decision as data (REQ-CUR-02): a
// profile declaring an engine boundary gets its launch pair wrapped —
// whichever path the driver takes, `session/list` stays cwd-scoped — a
// profile without one gets the identical pair back. The call site spreads
// this result; the conditional lives here, never inline, so the decision
// is pinned by tests rather than buried in one composition.
export const delegationEngineHooks = (
  profile: {
    readonly engineBoundary?: <T extends HarnessEngine>(engine: T, workspaceCwd?: string) => T
  },
  hooks: EngineBoundaryHookPair,
): EngineBoundaryHookPair =>
  profile.engineBoundary === undefined ? hooks : engineBoundaryHooks(profile.engineBoundary, hooks)
