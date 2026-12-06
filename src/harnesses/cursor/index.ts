import { defineHarnessAdapter, type HarnessAdapter } from "../../core/harness-contract"
import { cursorProfile } from "../../harness-profile"

export const cursorAdapter: HarnessAdapter = defineHarnessAdapter({
  id: cursorProfile.id,
  displayName: "Cursor",
  wireProtocol: 1,
})

export { openCursorSession } from "./session"
