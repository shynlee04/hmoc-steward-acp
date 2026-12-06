import { defineHarnessAdapter, type HarnessAdapter } from "../../core/harness-contract"
import { githubCopilotProfile } from "../../harness-profile"

export const githubCopilotAdapter: HarnessAdapter = defineHarnessAdapter({
  id: githubCopilotProfile.id,
  displayName: githubCopilotProfile.dialect.displayName,
  wireProtocol: 1,
})

export { openGithubCopilotSession } from "./session"
