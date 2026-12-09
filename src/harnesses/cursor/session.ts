import type { EngineLaunchInput, PreparedEngineLaunch } from "../../engine-launch"
import { cursorProfile } from "../../harness-profile"
import { openV1HarnessSession, type V1CanonicalSession } from "../v1-session"

export const openCursorSession = (
  input: EngineLaunchInput,
  prepare: (input: EngineLaunchInput) => PreparedEngineLaunch,
  prepared?: PreparedEngineLaunch,
): Promise<V1CanonicalSession> =>
  openV1HarnessSession("Cursor", input, prepare, prepared, cursorProfile.dialect.sessionSystemPromptMeta)
