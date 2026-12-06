import { defineHarnessAdapter, type HarnessAdapter } from "../../core/harness-contract"
import { claudeAcpProfile } from "../../harness-profile"

export const claudeAcpAdapter: HarnessAdapter = defineHarnessAdapter({
  id: claudeAcpProfile.id,
  displayName: claudeAcpProfile.dialect.displayName,
  wireProtocol: 1,
})

export { openClaudeAcpSession } from "./session"
