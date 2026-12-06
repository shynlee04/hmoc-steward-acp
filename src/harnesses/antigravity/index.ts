import { defineHarnessAdapter, type HarnessAdapter } from "../../core/harness-contract"

export const antigravityAdapter: HarnessAdapter = defineHarnessAdapter({
  id: "antigravity",
  displayName: "Antigravity",
  wireProtocol: 1,
})

export { openAntigravitySession } from "./session"
