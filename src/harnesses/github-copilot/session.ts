import type { EngineLaunchInput, PreparedEngineLaunch } from "../../engine-launch"
import { githubCopilotProfile } from "../../harness-profile"
import { openV1HarnessSession, type V1CanonicalSession } from "../v1-session"

export const openGithubCopilotSession = (
  input: EngineLaunchInput,
  prepare: (input: EngineLaunchInput) => PreparedEngineLaunch,
  prepared?: PreparedEngineLaunch,
): Promise<V1CanonicalSession> =>
  openV1HarnessSession("GitHub Copilot", input, prepare, prepared, githubCopilotProfile.dialect.sessionSystemPromptMeta)
