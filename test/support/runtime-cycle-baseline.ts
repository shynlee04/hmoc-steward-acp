import {
  diffCyclicEdgeKeys,
  edgeKey,
  executableLocalEdges,
  inspectCyclicGraph,
  type CycleViolation,
  type LocalEdge,
} from "./import-graph"

// Zero residual cyclic-edge debt after the ADR-026 7-edge runtime cut:
// any executable local cyclic edge (self-loop or intra-component) fails closed.
export const RUNTIME_RESIDUAL_CYCLIC_EDGES: readonly string[] = []

// Frozen identity pin of the zero-cycle baseline so edits cannot reintroduce
// cyclic edges without breaking both the edge list and this digest.
export const FROZEN_RUNTIME_RESIDUAL_CYCLIC_EDGES_PIN = {
  count: 0,
  sha256: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
} as const

export const MAX_RESIDUAL_CYCLIC_MODULES = 0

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
