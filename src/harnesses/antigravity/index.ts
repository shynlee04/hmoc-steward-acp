import { defineHarnessAdapter, type HarnessAdapter } from "../../core/harness-contract"
import { antigravityProfile } from "../../harness-antigravity"

export const antigravityAdapter: HarnessAdapter = defineHarnessAdapter({
  id: antigravityProfile.id,
  displayName: "Antigravity",
  wireProtocol: 1,
})
