import type { DetachedSubagentWatcherFactory } from "../core/detached-subagent-watcher"
import type { HarnessAdapter } from "../core/harness-contract"
import type { EngineLaunchInput, PreparedEngineLaunch } from "../engine-launch"
import {
  ACTIVE_HARNESS_IDS,
  REGISTERED_PROFILE_BY_ID,
  type ActiveHarnessId,
  type HarnessProfile,
} from "../harness-profile"
import { antigravityAdapter } from "./antigravity"
import { createAntigravityChildWatcher } from "./antigravity/child-work"
import { claudeAcpAdapter } from "./claude-acp"
import { cursorAdapter } from "./cursor"
import { devinAdapter } from "./devin"
import { githubCopilotAdapter } from "./github-copilot"
import { openV1HarnessSession, type V1CanonicalSession } from "./v1-session"

export type NativePrepareEngine = (input: EngineLaunchInput) => PreparedEngineLaunch

type CanonicalSessionOpener = (
  input: EngineLaunchInput,
  prepare: NativePrepareEngine,
  prepared?: PreparedEngineLaunch,
) => Promise<V1CanonicalSession>

const CANONICAL_ADAPTER_BY_ID: Readonly<Record<ActiveHarnessId, HarnessAdapter>> = Object.freeze({
  devin: devinAdapter,
  antigravity: antigravityAdapter,
  "claude-acp": claudeAcpAdapter,
  cursor: cursorAdapter,
  "github-copilot": githubCopilotAdapter,
})

const validatedAdapter = (id: ActiveHarnessId): HarnessAdapter => {
  const adapter = CANONICAL_ADAPTER_BY_ID[id]
  if (adapter.id !== id) {
    throw new Error(`harness adapter identity mismatch for ${id}: got ${adapter.id}`)
  }
  return adapter
}

export const CANONICAL_HARNESS_ADAPTERS: readonly HarnessAdapter[] = Object.freeze(
  ACTIVE_HARNESS_IDS.map((id) => validatedAdapter(id)),
)

const createV1SessionOpener = (profile: HarnessProfile, displayName: string): CanonicalSessionOpener =>
  (input, prepare, prepared) =>
    openV1HarnessSession(
      displayName,
      input,
      prepare,
      prepared,
      profile.dialect.sessionSystemPromptMeta,
      profile.dialect.sessionMcpMeta,
    )

const OPENERS_BY_ID: ReadonlyMap<string, CanonicalSessionOpener> = new Map(
  ACTIVE_HARNESS_IDS.map((id) => [
    id,
    createV1SessionOpener(REGISTERED_PROFILE_BY_ID[id], CANONICAL_ADAPTER_BY_ID[id].displayName),
  ]),
)

export const canonicalSessionOpenerFor = (
  harnessId: string,
  prepare: NativePrepareEngine,
): ((input: EngineLaunchInput, prepared?: PreparedEngineLaunch) => Promise<V1CanonicalSession>) | undefined => {
  const opener = OPENERS_BY_ID.get(harnessId)
  return opener === undefined ? undefined : (input, prepared) => opener(input, prepare, prepared)
}

export interface DetachedChildWatcherContext {
  readonly accountDirFor: (accountId: string) => string | undefined
  readonly extraArgsFor: (accountId?: string) => readonly string[] | undefined
}

type DetachedChildWatcherBuilder = (context: DetachedChildWatcherContext) => DetachedSubagentWatcherFactory

const DETACHED_CHILD_WATCHER_BUILDERS: ReadonlyMap<string, DetachedChildWatcherBuilder> = new Map([
  [antigravityAdapter.id, (context) => (opts) => {
    const pinnedHome = opts.accountId !== undefined ? context.accountDirFor(opts.accountId) : undefined
    const pinnedArgv = context.extraArgsFor(opts.accountId)
    return createAntigravityChildWatcher({
      ...opts,
      geminiHome: () => pinnedHome,
      ...(pinnedArgv === undefined ? {} : { argv: () => pinnedArgv }),
    })
  }],
])

export const detachedChildWatcherFor = (
  harnessId: string,
  context: DetachedChildWatcherContext,
): DetachedSubagentWatcherFactory | undefined => DETACHED_CHILD_WATCHER_BUILDERS.get(harnessId)?.(context)
