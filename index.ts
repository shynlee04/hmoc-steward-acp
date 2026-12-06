import { Plugin } from "@opencode/plugin"
import { PLUGIN_ID, setupDelegation } from "./src/delegation"

export const createDevinPlugin = () => Plugin.define({
  id: PLUGIN_ID,
  setup: setupDelegation,
})

export default createDevinPlugin()
