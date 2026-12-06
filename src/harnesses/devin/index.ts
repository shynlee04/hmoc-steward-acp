import { defineHarnessAdapter } from "../../core/harness-contract"
import type { HarnessAdapter } from "../../core/harness-contract"

export const devinAdapter: HarnessAdapter = defineHarnessAdapter({
  id: "devin",
  displayName: "Devin",
  wireProtocol: 1,
})

export { openDevinSession } from "./session"
