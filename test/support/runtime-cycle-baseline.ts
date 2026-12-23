import {
  diffCyclicEdgeKeys,
  edgeKey,
  executableLocalEdges,
  inspectCyclicGraph,
  type CycleViolation,
  type LocalEdge,
} from "./import-graph"

// Exact residual cyclic-edge debt after isolating clearTurnSinks. Narrowing
// only: every listed edge must stay live, stale entries must be removed, and
// any new cyclic edge (self-loop or intra-component) is rejected.
export const RUNTIME_RESIDUAL_CYCLIC_EDGES = [
  "src/opencode/runtime/admission-abort.ts -> src/opencode/runtime/lifecycle.ts",
  "src/opencode/runtime/admission-abort.ts -> src/opencode/runtime/mcp-bridge-session.ts",
  "src/opencode/runtime/engine-events.ts -> src/opencode/runtime/permission-outcomes.ts",
  "src/opencode/runtime/engine-events.ts -> src/opencode/runtime/permission-requests.ts",
  "src/opencode/runtime/engine-events.ts -> src/opencode/runtime/permissions-fs.ts",
  "src/opencode/runtime/engine-policy.ts -> src/opencode/runtime/state.ts",
  "src/opencode/runtime/lifecycle.ts -> src/opencode/runtime/admission-abort.ts",
  "src/opencode/runtime/lifecycle.ts -> src/opencode/runtime/mcp-bridge-session.ts",
  "src/opencode/runtime/lifecycle.ts -> src/opencode/runtime/permission-outcomes.ts",
  "src/opencode/runtime/lifecycle.ts -> src/opencode/runtime/permission-requests.ts",
  "src/opencode/runtime/lifecycle.ts -> src/opencode/runtime/permissions-fs.ts",
  "src/opencode/runtime/mcp-bridge-session.ts -> src/opencode/runtime/engine-policy.ts",
  "src/opencode/runtime/mcp-bridge-session.ts -> src/opencode/runtime/state.ts",
  "src/opencode/runtime/permission-gates.ts -> src/opencode/runtime/mcp-bridge-session.ts",
  "src/opencode/runtime/permission-gates.ts -> src/opencode/runtime/permission-outcomes.ts",
  "src/opencode/runtime/permission-gates.ts -> src/opencode/runtime/permission-requests.ts",
  "src/opencode/runtime/permission-gates.ts -> src/opencode/runtime/permission-router.ts",
  "src/opencode/runtime/permission-gates.ts -> src/opencode/runtime/permissions-fs.ts",
  "src/opencode/runtime/permission-outcomes.ts -> src/opencode/runtime/permission-requests.ts",
  "src/opencode/runtime/permission-requests.ts -> src/opencode/runtime/lifecycle.ts",
  "src/opencode/runtime/permission-requests.ts -> src/opencode/runtime/permission-gates.ts",
  "src/opencode/runtime/permission-requests.ts -> src/opencode/runtime/permission-outcomes.ts",
  "src/opencode/runtime/permission-requests.ts -> src/opencode/runtime/permissions-fs.ts",
  "src/opencode/runtime/permission-router.ts -> src/opencode/runtime/lifecycle.ts",
  "src/opencode/runtime/permission-router.ts -> src/opencode/runtime/permission-outcomes.ts",
  "src/opencode/runtime/permission-router.ts -> src/opencode/runtime/permission-requests.ts",
  "src/opencode/runtime/permission-router.ts -> src/opencode/runtime/permissions-fs.ts",
  "src/opencode/runtime/permissions-fs.ts -> src/opencode/runtime/permission-outcomes.ts",
  "src/opencode/runtime/state.ts -> src/opencode/runtime/engine-events.ts",
  "src/opencode/runtime/state.ts -> src/opencode/runtime/lifecycle.ts",
  "src/opencode/runtime/state.ts -> src/opencode/runtime/permission-router.ts",
] as const

// Frozen identity pin of the reviewed 31 residual edges so edits cannot hide
// additions, equal-count substitutions, or removals without narrowing this pin.
export const FROZEN_RUNTIME_RESIDUAL_CYCLIC_EDGES_PIN = {
  count: 31,
  sha256: "e1ce3523ace1bae9df6cc598af524004ae7b97a9e35368882d0ee7aae8143a18",
} as const

export const MAX_RESIDUAL_CYCLIC_MODULES = 11

export interface RuntimeCycleScan {
  readonly componentSizes: readonly number[]
  readonly cyclicEdgeKeys: readonly string[]
  readonly residualModules: readonly string[]
  readonly violations: readonly CycleViolation[]
}

export const scanRuntimeCycles = (root: string, files: readonly string[]): RuntimeCycleScan => {
  const edges: LocalEdge[] = executableLocalEdges(root, files)
  const report = inspectCyclicGraph(files, edges)
  const cyclicEdgeKeys = report.cyclicEdges.map(edgeKey)
  const violations = diffCyclicEdgeKeys(cyclicEdgeKeys, RUNTIME_RESIDUAL_CYCLIC_EDGES)
  const modules = new Set<string>()
  for (const edge of report.cyclicEdges) {
    modules.add(edge.from)
    modules.add(edge.to)
  }
  return {
    componentSizes: report.components.map((component) => component.length),
    cyclicEdgeKeys,
    residualModules: [...modules].sort(),
    violations,
  }
}
