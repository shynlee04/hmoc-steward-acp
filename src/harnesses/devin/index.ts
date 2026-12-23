import { defineHarnessAdapter, type HarnessAdapter } from "../../core/harness-contract"
import { devinProfile } from "../../harness-profile"

export const devinAdapter: HarnessAdapter = defineHarnessAdapter({
  id: devinProfile.id,
  displayName: "Devin",
  wireProtocol: 1,
})
