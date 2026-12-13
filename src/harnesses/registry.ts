import type { DetachedSubagentWatcherFactory } from "../core/detached-subagent-watcher"
import type { HarnessAdapter } from "../core/harness-contract"
import type { EngineLaunchInput, PreparedEngineLaunch } from "../engine-launch"
import { RUNTIME_PROFILES } from "../harness-profile"
import { antigravityAdapter, openAntigravitySession } from "./antigravity"
import { createAntigravityChildWatcher } from "./antigravity/child-work"
import { claudeAcpAdapter, openClaudeAcpSession } from "./claude-acp"
import { cursorAdapter, openCursorSession } from "./cursor"
import { devinAdapter, openDevinSession } from "./devin"
import { githubCopilotAdapter, openGithubCopilotSession } from "./github-copilot"
import type { V1CanonicalSession } from "./v1-session"

export { RUNTIME_PROFILES }

export type NativePrepareEngine = (input: EngineLaunchInput) => PreparedEngineLaunch

export type CanonicalSessionOpener = (
  input: EngineLaunchInput,
  prepare: NativePrepareEngine,
  prepared?: PreparedEngineLaunch,
) => Promise<V1CanonicalSession>

export const CANONICAL_HARNESS_ADAPTERS: readonly HarnessAdapter[] = Object.freeze([
  devinAdapter,
  antigravityAdapter,
  claudeAcpAdapter,
  cursorAdapter,
  githubCopilotAdapter,
])

export const SESSION_OPENERS: Readonly<Record<string, CanonicalSessionOpener>> = {
  [devinAdapter.id]: openDevinSession,
  [antigravityAdapter.id]: openAntigravitySession,
  [claudeAcpAdapter.id]: openClaudeAcpSession,
  [cursorAdapter.id]: openCursorSession,
  [githubCopilotAdapter.id]: openGithubCopilotSession,
}

export const canonicalSessionOpenerFor = (
  harnessId: string,
  prepare: NativePrepareEngine,
): ((input: EngineLaunchInput, prepared?: PreparedEngineLaunch) => Promise<V1CanonicalSession>) | undefined => {
  const opener = SESSION_OPENERS[harnessId]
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
