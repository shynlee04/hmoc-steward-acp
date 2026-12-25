// Type declarations for src/installer-config-scope.mjs — installer config
// discovery precedence, plugin-entry planning and guarded atomic writes.
// Keep in sync with the .mjs exports.

export interface InstallerConfigWriteContext {
  readonly hostCtx: { readonly platform: string }
  readonly fail: (code: number, lines: readonly string[]) => never
  readonly packageName: string
}

export interface PlannedPluginEntry {
  readonly i: number
  readonly entry: unknown
  readonly kind: "remove" | "add-string" | "add-object" | "other"
  readonly target: string | undefined
  readonly final: string | undefined
  readonly finalFamily: "old" | "new" | undefined
}

export type InstallerPluginPlan =
  | { readonly ok: false; readonly kind: "multiple-specs"; readonly specs: readonly string[] }
  | { readonly ok: false; readonly kind: "divergent-options" }
  | {
      readonly ok: true
      readonly plans: readonly PlannedPluginEntry[]
      readonly dropped: ReadonlySet<number>
      readonly covered: boolean
      readonly blocked: boolean
    }

export interface PlanInstallerPluginOptions {
  readonly isStewardSpec?: (target: string) => boolean
}

export declare const familyOfPluginSpec: (target: string) => "old" | "new" | undefined
export declare const canonicalJson: (value: unknown) => string
export declare const resolveInstallerConfigPath: (
  scope: string,
  isFile: (candidate: string) => boolean,
  project?: boolean,
  platform?: string,
) => string
export declare const planInstallerPluginEntries: (
  entries: readonly unknown[],
  spec: string,
  pluginId: string,
  options?: PlanInstallerPluginOptions,
) => InstallerPluginPlan
export declare const writeInstallerConfigAtomically: (
  file: string,
  updated: string,
  context: InstallerConfigWriteContext,
) => void
