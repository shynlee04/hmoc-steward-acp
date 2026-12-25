import type { OwnerScope, ToolKey } from "../core/harness-bundle"

export type { OwnerScope, ToolKey }

export const ownerScopeForRoot = (accountScope: string, parentForeignId: string): OwnerScope =>
  Object.freeze({
    accountScope,
    parentForeignId,
    launchId: "root",
    childId: null,
  })

export const ownerScopeForChild = (
  accountScope: string,
  parentForeignId: string,
  launchId: string,
  childId: string,
): OwnerScope =>
  Object.freeze({
    accountScope,
    parentForeignId,
    launchId,
    childId,
  })

export const ownerScopeKey = (scope: OwnerScope): string =>
  JSON.stringify([
    scope.accountScope,
    scope.parentForeignId,
    scope.launchId,
    scope.childId,
  ])

// Injective canonical tuple serialization so value-equal ToolKeys map to one
// slot without delimiter collisions across arbitrary session/tool IDs.
export const toolKey = (scope: OwnerScope, rawToolCallId: string): string =>
  JSON.stringify([
    scope.accountScope,
    scope.parentForeignId,
    scope.launchId,
    scope.childId,
    rawToolCallId,
  ])
