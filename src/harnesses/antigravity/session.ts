import type { EngineLaunchInput, PreparedEngineLaunch } from "../../engine-launch"
import { antigravityDialect } from "../../wire-dialect"
import { openV1HarnessSession, type V1CanonicalSession } from "../v1-session"

export const openAntigravitySession = (
  input: EngineLaunchInput,
  prepare: (input: EngineLaunchInput) => PreparedEngineLaunch,
  prepared?: PreparedEngineLaunch,
): Promise<V1CanonicalSession> =>
  openV1HarnessSession("Antigravity", input, prepare, prepared, antigravityDialect.sessionSystemPromptMeta)
