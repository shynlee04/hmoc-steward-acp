import type { EngineLaunchInput, PreparedEngineLaunch } from "../../engine-launch"
import { openV1HarnessSession, type V1CanonicalSession } from "../v1-session"

export const openClaudeAcpSession = (
  input: EngineLaunchInput,
  prepare: (input: EngineLaunchInput) => PreparedEngineLaunch,
  prepared?: PreparedEngineLaunch,
): Promise<V1CanonicalSession> =>
  openV1HarnessSession("Claude Agent ACP", input, prepare, prepared)
