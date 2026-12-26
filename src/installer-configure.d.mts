// Type declarations for src/installer-configure.mjs — interactive guided
// configuration and pure JSONC plugin-entry merge for bin/hmoc-steward-acp.mjs.
// Keep in sync with the .mjs exports.

import type { PlanInstallerPluginOptions, PlannedPluginEntry } from "./installer-config-scope.mjs"

export interface JsoncFormatOptions {
  readonly formattingOptions?: {
    readonly tabSize?: number
    readonly insertSpaces?: boolean
  }
}

export type ApplyConfiguredPluginResult =
  | {
      readonly ok: true
      readonly text: string
      readonly changed: boolean
      readonly expected: readonly unknown[]
    }
  | {
      readonly ok: false
      readonly reason: string
    }

export interface ReadlinePromptHandle {
  readonly ask: (prompt: string) => Promise<string | null>
  readonly close: () => void
}

export interface ScopeTargetResolution {
  readonly configPath: string
  readonly existingEntry?: unknown
  readonly detectedHarnesses?: Readonly<Record<string, string | undefined>>
  readonly abortReason?: "error" | "blocked"
}

export interface InteractiveConfigureContext {
  readonly spec: string
  readonly scopeFixed: boolean
  readonly initialProjectScope: boolean
  readonly resolveScopeTarget: (projectScope: boolean) => string | ScopeTargetResolution
  readonly existingEntry?: unknown
  readonly reset?: boolean
  readonly detectedHarnesses?: Readonly<Record<string, string | undefined>>
  readonly resolveExe: (candidate: string) => string | undefined
  readonly ask: (prompt: string) => Promise<string | null | undefined>
  readonly write: (text: string) => void
}

export type InteractiveConfigureResult =
  | {
      readonly cancelled: true
      readonly projectScope?: boolean
      readonly configPath?: string
      readonly abortReason?: "error" | "blocked"
    }
  | {
      readonly cancelled: false
      readonly projectScope: boolean
      readonly configPath: string
      readonly preset: "recommended" | "same-provider" | "custom"
      readonly configuredOptions: Readonly<Record<string, unknown>> | null
      readonly projectedEntry: string | Readonly<Record<string, unknown>>
    }

export declare const applyConfiguredPluginEntry: (
  text: string,
  entries: readonly unknown[],
  plans: readonly PlannedPluginEntry[],
  dropped: ReadonlySet<number>,
  covered: boolean,
  blocked: boolean,
  spec: string,
  configuredOptions?: Readonly<Record<string, unknown>> | null,
  fmt?: JsoncFormatOptions,
  options?: PlanInstallerPluginOptions,
) => ApplyConfiguredPluginResult

export declare const isCompatibilityHarnessId: (id: string) => boolean

export declare const findHarnessOptInConflicts: (options: unknown) => string[]

export declare const isInteractiveTerminal: (
  input?: NodeJS.ReadableStream & { readonly isTTY?: boolean },
  output?: NodeJS.WritableStream & { readonly isTTY?: boolean },
) => boolean

export declare const createReadlinePrompt: (
  input?: NodeJS.ReadableStream,
  output?: NodeJS.WritableStream,
) => ReadlinePromptHandle

export declare const runInteractiveConfigure: (
  ctx: InteractiveConfigureContext,
) => Promise<InteractiveConfigureResult>
