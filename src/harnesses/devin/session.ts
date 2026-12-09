import type { EngineLaunchInput, PreparedEngineLaunch } from "../../engine-launch"
import { devinProfile } from "../../harness-profile"
import { openV1HarnessSession, type V1CanonicalSession } from "../v1-session"

export const openDevinSession = (
  input: EngineLaunchInput,
  prepare: (input: EngineLaunchInput) => PreparedEngineLaunch,
  prepared?: PreparedEngineLaunch,
): Promise<V1CanonicalSession> =>
  openV1HarnessSession("Devin", input, prepare, prepared, devinProfile.dialect.sessionSystemPromptMeta)
