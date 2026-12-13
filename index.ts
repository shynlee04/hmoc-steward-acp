import { Plugin } from "@opencode/plugin"
import { PLUGIN_ID, setupDelegation } from "./src/delegation"

export const createStewardAcpPlugin = () => Plugin.define({
  id: PLUGIN_ID,
  setup: setupDelegation,
})

export default createStewardAcpPlugin()
