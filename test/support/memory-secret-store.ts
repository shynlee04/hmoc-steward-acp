import type { SecretStore } from "../../src/opencode/provider-settings-store"

export const createMemorySecretStore = (): SecretStore => {
  const map = new Map<string, string>()
  return {
    get: async (key) => map.get(key),
    set: async (key, value) => { map.set(key, value) },
    remove: async (key) => { map.delete(key) },
  }
}
