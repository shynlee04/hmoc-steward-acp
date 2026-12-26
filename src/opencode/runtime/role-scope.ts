import type { NativeRoleScope } from "../../core/permission-policy"
import type { NativeDelegationDriverOptions } from "../provider-types"

// Absent port stays `unestablished`; a failed read folds into `unknown` so
// callers refuse fail-closed rather than widening an explicit restriction.
export const readFreshRoleScope = async (
  roleScope: NativeDelegationDriverOptions["roleScope"],
  input: { readonly sessionID: string; readonly agentID: string },
): Promise<NativeRoleScope> => {
  if (roleScope === undefined) return { kind: "unestablished" }
  return roleScope(input).catch(
    (error: unknown): NativeRoleScope => ({
      kind: "unknown",
      agent: input.agentID,
      reason: `acting agent read failed: ${error instanceof Error ? error.message : String(error)}`,
    }),
  )
}
