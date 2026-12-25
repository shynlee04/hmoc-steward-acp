import { chmodSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { atomicRenameWithRetry, isWindowsPlatform, pathFor } from "./cross-os-platform.mjs"

const STEWARD_DISABLE_IDS = ["hivemind-steward-oc-devin", "hmoc-steward-acp"]
const OLD_BASES = new Set([
  "hivemind-steward-oc-devin",
  "github:shynlee04/hivemind-steward-oc-devin",
])
const NEW_BASES = new Set(["hmoc-steward-acp", "github:shynlee04/hmoc-steward-acp"])

const namePart = (target) => {
  const s = target.startsWith("npm:") ? target.slice(4) : target
  const i = s.indexOf("@")
  return i <= 0 ? s : s.slice(0, i)
}

export const familyOfPluginSpec = (target) =>
  OLD_BASES.has(namePart(target)) ? "old" : NEW_BASES.has(namePart(target)) ? "new" : undefined

const configCandidates = (scope, project, p) => [
  ...(project ? [p.join(scope, ".opencode", "opencode.jsonc"), p.join(scope, ".opencode", "opencode.json")] : []),
  p.join(scope, "opencode.jsonc"),
  p.join(scope, "opencode.json"),
]

export const resolveInstallerConfigPath = (scope, isFile, project = false, platform = undefined) => {
  const p = platform === undefined ? path : pathFor(platform)
  const candidates = configCandidates(scope, project, p)
  return candidates.find((candidate) => isFile(candidate)) ?? p.join(scope, "opencode.json")
}

const selectorMatchesPluginId = (selector, id) =>
  selector === "*" || (selector.endsWith(".*") ? id.startsWith(selector.slice(0, -1)) : selector === id)

const matchesStewardDisableSelector = (selector) =>
  STEWARD_DISABLE_IDS.some((id) => selectorMatchesPluginId(selector, id))

const isPatternTarget = (t) => t === "*" || t.endsWith(".*") || t.startsWith("opencode.")

const entryRest = (entry) => {
  const { package: _omit, ...rest } = entry
  return rest
}

export const canonicalJson = (v) =>
  JSON.stringify(v, (_k, val) =>
    val !== null && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(Object.keys(val).sort().map((k) => [k, val[k]]))
      : val,
  )

export const planInstallerPluginEntries = (entries, spec, pluginId, options = {}) => {
  const isStewardSpec = typeof options?.isStewardSpec === "function" ? options.isStewardSpec : () => false
  const specFamily = familyOfPluginSpec(spec)
  const specIsLocalSteward = specFamily === undefined && isStewardSpec(spec)
  const specIsSteward = specFamily === "new" || specIsLocalSteward

  const plans = entries.map((entry, i) => {
    if (typeof entry === "string") {
      return entry.startsWith("-") && entry.length > 1
        ? { i, entry, kind: "remove", target: entry.slice(1) }
        : { i, entry, kind: "add-string", target: entry }
    }
    if (entry !== null && typeof entry === "object" && !Array.isArray(entry) && typeof entry.package === "string") {
      return { i, entry, kind: "add-object", target: entry.package }
    }
    return { i, entry, kind: "other", target: undefined }
  })

  for (const p of plans) {
    p.final =
      p.kind !== "remove" && specIsSteward && p.target !== undefined && familyOfPluginSpec(p.target) === "old"
        ? spec
        : p.target
    p.finalFamily =
      p.kind === "remove"
        ? undefined
        : (familyOfPluginSpec(p.final ?? "") ?? (p.final !== undefined && isStewardSpec(p.final) ? "new" : undefined))
  }

  const barrierIdxs = plans.filter((p) => p.kind === "remove" && matchesStewardDisableSelector(p.target)).map((p) => p.i)
  const firstFamilyAddIdx = plans.find((p) => (p.kind === "add-string" || p.kind === "add-object") && p.finalFamily !== undefined)?.i
  const isPostBarrierBareIdReenable = (p) =>
    p.kind === "add-string" &&
    p.target === pluginId &&
    firstFamilyAddIdx !== undefined &&
    barrierIdxs.some((b) => firstFamilyAddIdx < b && b < p.i)

  let familyFinals = []
  if (specIsSteward) {
    familyFinals = [
      ...new Set(
        plans
          .filter((p) => (p.kind === "add-string" || p.kind === "add-object") && p.finalFamily !== undefined && !isPostBarrierBareIdReenable(p))
          .map((p) => p.final),
      ),
    ]
    if (familyFinals.length > 1) {
      return { ok: false, kind: "multiple-specs", specs: familyFinals }
    }
    if (familyFinals.length === 1 && familyFinals[0] !== spec) {
      for (const p of plans) {
        if (isPostBarrierBareIdReenable(p)) {
          p.final = p.target
          p.finalFamily = familyOfPluginSpec(p.final ?? "")
        }
      }
    }
  }

  const dropped = new Set()
  const payloadOf = (p) => (p.kind === "add-string" ? "" : canonicalJson(entryRest(entries[p.i])))
  const specAdds = plans.filter((p) => (p.kind === "add-string" || p.kind === "add-object") && p.final === spec)
  const segments = new Map()
  for (const p of specAdds) {
    const seg = barrierIdxs.filter((b) => b < p.i).length
    if (!segments.has(seg)) segments.set(seg, [])
    segments.get(seg).push(p)
  }
  for (const group of segments.values()) {
    if (group.length < 2) continue
    const firstOf = new Map()
    const lastOf = new Map()
    for (const p of group) {
      const pl = payloadOf(p)
      if (!firstOf.has(pl)) firstOf.set(pl, p)
      lastOf.set(pl, p)
    }
    let survivors
    if (lastOf.size === 1) {
      survivors = [firstOf.values().next().value]
    } else {
      survivors = group.filter((p) => lastOf.get(payloadOf(p)) === p)
      const objectPayloads = new Set(survivors.filter((p) => p.kind === "add-object").map(payloadOf))
      if (objectPayloads.size > 1) return { ok: false, kind: "divergent-options" }
      if (survivors[survivors.length - 1].kind === "add-object") {
        survivors = survivors.filter((p) => p.kind === "add-object")
      }
    }
    for (const p of group) if (!survivors.includes(p)) dropped.add(p.i)
  }

  const packagesMap = new Map()
  const enabled = new Set()
  let removedUs = false
  for (const p of plans) {
    if (dropped.has(p.i)) continue
    if (p.kind === "remove") {
      for (const id of [...enabled]) if (selectorMatchesPluginId(p.target, id)) enabled.delete(id)
      if (matchesStewardDisableSelector(p.target)) {
        enabled.delete(pluginId)
        removedUs = true
      }
      continue
    }
    if (p.kind !== "add-string" && p.kind !== "add-object") continue
    const matched = [...packagesMap.values()].filter((id) => selectorMatchesPluginId(p.final, id))
    if (matched.length > 0 || isPatternTarget(p.final)) {
      for (const id of matched) enabled.add(id)
      continue
    }
    const id = p.finalFamily !== undefined ? pluginId : `foreign:${p.final}`
    const previous = packagesMap.get(p.final)
    if (previous !== undefined) enabled.delete(previous)
    packagesMap.set(p.final, id)
    enabled.add(id)
  }
  const covered = specIsSteward
    ? [...packagesMap.keys()].some((t) => familyOfPluginSpec(t) === "new" || isStewardSpec(t))
    : packagesMap.has(spec)
  const blocked = !enabled.has(pluginId) && removedUs && (specFamily !== undefined || specIsLocalSteward)
  if (specIsLocalSteward && !blocked && familyFinals.length === 1 && familyFinals[0] !== spec) {
    return { ok: false, kind: "multiple-specs", specs: [familyFinals[0], spec] }
  }
  return { ok: true, plans, dropped, covered, blocked }
}

export const writeInstallerConfigAtomically = (file, updated, { hostCtx, fail, packageName }) => {
  const dir = path.dirname(file)
  mkdirSync(dir, { recursive: true })
  const mode = statSync(file, { throwIfNoEntry: false })?.mode
  let tmp
  for (let n = 0; n < 20 && tmp === undefined; n++) {
    const candidate = path.join(dir, `${path.basename(file)}.${process.pid}.${n}.tmp`)
    try {
      writeFileSync(candidate, updated, { flag: "wx", mode: mode ?? 0o600 })
      tmp = candidate
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
    }
  }
  if (tmp === undefined) fail(3, [`[${packageName}] cannot allocate a temporary file next to ${file}.`])
  let renamed = false
  try {
    if (!isWindowsPlatform(hostCtx.platform) && mode !== undefined) chmodSync(tmp, mode & 0o777)
    atomicRenameWithRetry(tmp, file, { ctx: hostCtx })
    renamed = true
  } finally {
    if (!renamed) rmSync(tmp, { force: true })
  }
}
