import { createInterface } from "node:readline/promises"
import { applyEdits, findNodeAtLocation, modify, parse, parseTree } from "jsonc-parser"
import {
  HARNESS_DEFAULT_TIERS,
  HARNESS_DIAGNOSTIC_LABELS,
  HARNESS_PROVIDER_IDS,
} from "./harness-descriptors.mjs"
import { HARNESS_ACP_RESOLUTION, RUNTIME_HARNESS_IDS } from "./host-detect-fold.mjs"
import { canonicalJson, familyOfPluginSpec } from "./installer-config-scope.mjs"

const isValidBridgeValue = (v) =>
  typeof v === "boolean" || v === "same-provider" || v === "same-provider-auto"

export const isCompatibilityHarnessId = (id) =>
  Object.hasOwn(HARNESS_DEFAULT_TIERS, id) && HARNESS_DEFAULT_TIERS[id] === "compatibility"

const DEFAULT_FMT = { formattingOptions: { tabSize: 2, insertSpaces: true } }
const MAX_RETRIES = 5
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"])

const PRESET_OPTIONS = [
  { value: "recommended", label: "Recommended defaults (cross-provider bridge, explicit-only denies, auto-detected CLIs)" },
  { value: "same-provider", label: 'Strict same-provider isolation (bridge: "same-provider", explicit-only denies)' },
  { value: "custom", label: "Custom options (bridge mode, deny policy, compatibility adapters, binary overrides)" },
]
const BRIDGE_OPTIONS = [
  { value: true, label: "true — Cross-provider bridging enabled" },
  { value: "same-provider", label: '"same-provider" — Strict same-provider isolation' },
  { value: "same-provider-auto", label: '"same-provider-auto" — Same-provider only when eligible bridged host tools or custom same-provider agents exist' },
  { value: false, label: "false — Disable bridging (fail-closed)" },
]
const DENY_OPTIONS = [
  { value: "explicit-only", label: '"explicit-only" — Persist only explicit deny rule edits' },
  { value: "persist-plain-reject", label: '"persist-plain-reject" — Persist plain rejections as exact-key denies' },
]

const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v)
const safeOwn = (obj, key) => isRecord(obj) && !UNSAFE_KEYS.has(key) && Object.hasOwn(obj, key)
const extraEntryProps = (entry) =>
  isRecord(entry) ? Object.fromEntries(Object.entries(entry).filter(([k]) => k !== "package" && k !== "options" && !UNSAFE_KEYS.has(k))) : {}
const lineIndent = (text, offset) => {
  const lead = text.slice(text.lastIndexOf("\n", offset - 1) + 1, offset)
  return /^[ \t]*$/.test(lead) ? lead : null
}
const spliceAt = (text, offset, inserted) => `${text.slice(0, offset)}${inserted}${text.slice(offset)}`
const rowJson = (row, indent, tabSize) =>
  indent === null ? JSON.stringify(row) : JSON.stringify(row, null, tabSize).split("\n").map((l, i) => (i === 0 ? l : indent + l)).join("\n")
const formatRows = (rows, indent, tabSize) =>
  rows.map((r) => rowJson(r, indent, tabSize)).join(indent === null ? ", " : `,\n${indent}`)

const appendArrayRows = (text, node, rows, tabSize) => {
  const close = node.offset + node.length - 1
  const children = node.children ?? []
  if (children.length === 0) {
    if (!text.slice(node.offset + 1, close).includes("\n")) return spliceAt(text, close, formatRows(rows, null, tabSize))
    const closeIndent = lineIndent(text, close) ?? ""
    const indent = closeIndent + " ".repeat(tabSize)
    return spliceAt(text, close, `${indent}${formatRows(rows, indent, tabSize)}\n${closeIndent}`)
  }
  const last = children[children.length - 1]
  const indent = lineIndent(text, last.offset)
  return spliceAt(text, last.offset + last.length, (indent === null ? ", " : `,\n${indent}`) + formatRows(rows, indent, tabSize))
}

const appendArrayProperty = (text, node, key, rows, tabSize) => {
  const step = " ".repeat(tabSize)
  const close = node.offset + node.length - 1
  const children = node.children ?? []
  const compact = `"${key}": [${formatRows(rows, null, tabSize)}]`
  const block = (pIndent, suffix) => `"${key}": [\n${pIndent}${step}${formatRows(rows, pIndent + step, tabSize)}\n${pIndent}]${suffix}`
  if (children.length === 0) {
    if (!text.slice(node.offset + 1, close).includes("\n")) return spliceAt(text, close, compact)
    const closeIndent = lineIndent(text, close) ?? ""
    return spliceAt(text, close, `${closeIndent}${step}${block(closeIndent + step, `\n${closeIndent}`)}`)
  }
  const last = children[children.length - 1]
  const pIndent = lineIndent(text, last.offset)
  return spliceAt(text, last.offset + last.length, pIndent === null ? `, ${compact}` : `,\n${pIndent}${block(pIndent, "")}`)
}

const skipComment = (cur, pos, limit, sameLineOnly) => {
  if (cur[pos] === "/" && cur[pos + 1] === "/") {
    const nl = cur.indexOf("\n", pos)
    return nl === -1 || nl > limit ? limit : nl
  }
  if (cur[pos] === "/" && cur[pos + 1] === "*") {
    const end = cur.indexOf("*/", pos + 2)
    return end === -1 || (sameLineOnly && cur.slice(pos, end).includes("\n")) ? -1 : Math.min(end + 2, limit)
  }
  return pos
}

const commaBetween = (cur, from, to) => {
  for (let i = from; i < to; ) {
    const next = skipComment(cur, i, to, false)
    if (next === -1) return -1
    if (next !== i) {
      i = next
      continue
    }
    if (cur[i] === ",") return i
    i++
  }
  return -1
}

// Same-line comma and inline comment belong to a dropped element; comments on other lines stay intact.
const sameLineTail = (cur, from) => {
  let p = from
  let sawComma = false
  for (;;) {
    while (p < cur.length && (cur[p] === " " || cur[p] === "\t" || cur[p] === "\r")) p++
    if (cur[p] === ",") {
      sawComma = true
      p++
      continue
    }
    const next = skipComment(cur, p, cur.length, true)
    if (next > p) {
      p = next
      continue
    }
    return { end: p, sawComma }
  }
}

const removeDroppedEntries = (cur, dropped, expectedLength) => {
  const treeErrors = []
  const tree = parseTree(cur, treeErrors, { allowTrailingComma: true })
  const pluginsNode = tree === undefined ? undefined : findNodeAtLocation(tree, ["plugins"])
  const children = pluginsNode?.children ?? []
  if (treeErrors.length || children.length !== expectedLength) return null
  const spans = []
  const closeBracket = pluginsNode.offset + pluginsNode.length - 1
  const addSep = (from, to, required) => {
    const sep = commaBetween(cur, from, to)
    if (sep >= 0) spans.push([sep, sep + 1])
    return !required || sep >= 0
  }
  for (const i of [...dropped].sort((a, b) => b - a)) {
    const end = children[i].offset + children[i].length
    const tail = sameLineTail(cur, end)
    spans.push([children[i].offset, tail.end])
    if (i === children.length - 1) {
      let prev = i - 1
      while (prev >= 0 && dropped.has(prev)) prev--
      if (prev >= 0 && !addSep(children[prev].offset + children[prev].length, children[prev + 1].offset, true)) return null
      if (!tail.sawComma) addSep(end, closeBracket, false)
    } else if (!tail.sawComma && !addSep(end, children[i + 1].offset, true)) return null
  }
  spans.sort((a, b) => a[0] - b[0])
  const merged = []
  for (const [s, e] of spans) {
    const last = merged[merged.length - 1]
    if (last !== undefined && s <= last[1]) last[1] = Math.max(last[1], e)
    else merged.push([s, e])
  }
  return merged.reduceRight((acc, [s, e]) => acc.slice(0, s) + acc.slice(e), cur)
}

export const applyConfiguredPluginEntry = (
  text, entries, plans, dropped, covered, blocked, spec, configuredOptions = undefined, fmt = DEFAULT_FMT, options = {},
) => {
  const tabSize = fmt?.formattingOptions?.tabSize ?? 2
  const origErrors = []
  const origDoc = parse(text, origErrors, { allowTrailingComma: true })
  if (origErrors.length || !isRecord(origDoc)) return { ok: false, reason: "invalid-source-jsonc" }

  const isStewardSpec = typeof options?.isStewardSpec === "function" ? options.isStewardSpec : () => false
  const specIsSteward = familyOfPluginSpec(spec) === "new" || isStewardSpec(spec)
  const targetIdx = blocked || configuredOptions === undefined
    ? undefined
    : plans.find((p) => (p.kind === "add-string" || p.kind === "add-object") && !dropped.has(p.i) && (p.final === spec || (specIsSteward && p.finalFamily === "new")))?.i

  const desiredFor = (p) => {
    if (p.kind === "remove") return `-${p.target}`
    if (p.kind !== "add-string" && p.kind !== "add-object") return entries[p.i]
    if (configuredOptions === undefined || p.i !== targetIdx) return p.kind === "add-string" ? p.final : { ...entries[p.i], package: p.final }
    const extra = p.kind === "add-object" ? extraEntryProps(entries[p.i]) : {}
    if (configuredOptions === null) return Object.keys(extra).length > 0 ? { ...extra, package: p.final } : p.final
    return { ...extra, package: p.final, options: configuredOptions }
  }

  let cur = text
  for (const p of plans) {
    if (dropped.has(p.i) || (p.kind !== "add-string" && p.kind !== "add-object")) continue
    if (configuredOptions !== undefined && p.i === targetIdx) {
      const desired = desiredFor(p)
      if (canonicalJson(entries[p.i]) === canonicalJson(desired)) continue
      if (p.kind === "add-object" && isRecord(desired)) {
        if (p.final !== p.target) cur = applyEdits(cur, modify(cur, ["plugins", p.i, "package"], p.final, fmt))
        cur = applyEdits(cur, modify(cur, ["plugins", p.i, "options"], configuredOptions === null ? undefined : configuredOptions, fmt))
      } else cur = applyEdits(cur, modify(cur, ["plugins", p.i], desired, fmt))
      continue
    }
    if (p.final !== p.target) cur = applyEdits(cur, modify(cur, p.kind === "add-object" ? ["plugins", p.i, "package"] : ["plugins", p.i], spec, fmt))
  }

  if (dropped.size) {
    cur = removeDroppedEntries(cur, dropped, entries.length)
    if (cur === null) return { ok: false, reason: "dropped-removal-failed" }
  }

  const appended = configuredOptions === undefined || configuredOptions === null ? spec : { package: spec, options: configuredOptions }
  if (!covered && !blocked) {
    const appendTree = parseTree(cur, [], { allowTrailingComma: true })
    const pluginsNode = appendTree?.type === "object"
      ? (appendTree.children ?? []).filter((c) => c.type === "property" && c.children?.[0]?.value === "plugins").pop()?.children?.[1]
      : undefined
    if (appendTree?.type !== "object" || (pluginsNode !== undefined && pluginsNode.type !== "array")) return { ok: false, reason: "invalid-append-target" }
    cur = pluginsNode === undefined ? appendArrayProperty(cur, appendTree, "plugins", [appended], tabSize) : appendArrayRows(cur, pluginsNode, [appended], tabSize)
  }

  const expected = plans.filter((p) => !dropped.has(p.i)).map(desiredFor)
  if (!covered && !blocked) expected.push(appended)
  if (cur !== text) {
    const checkErrors = []
    const checkDoc = parse(cur, checkErrors, { allowTrailingComma: true })
    const { plugins: _origPlugins, ...expectedMeta } = origDoc
    const { plugins: checkPlugins, ...checkMeta } = isRecord(checkDoc) ? checkDoc : {}
    if (checkErrors.length || !Array.isArray(checkPlugins) || canonicalJson(checkPlugins) !== canonicalJson(expected) || canonicalJson(checkMeta) !== canonicalJson(expectedMeta)) {
      return { ok: false, reason: "edit-invariant-failed" }
    }
  }
  return { ok: true, text: cur, changed: cur !== text, expected }
}

export const isInteractiveTerminal = (input = process.stdin, output = process.stdout) =>
  Boolean(input?.isTTY && output?.isTTY)

export const createReadlinePrompt = (input = process.stdin, output = process.stdout) => {
  const rl = createInterface({ input, output })
  let closed = false
  let abortCtrl
  const close = () => {
    if (closed) return
    closed = true
    rl.close()
  }
  rl.on("SIGINT", () => {
    abortCtrl?.abort()
    close()
  })
  rl.on("close", () => { closed = true })
  return {
    ask: async (prompt) => {
      if (closed) return null
      abortCtrl = new AbortController()
      try { return await rl.question(prompt, { signal: abortCtrl.signal }) } catch { return null } finally { abortCtrl = undefined }
    },
    close,
  }
}

const safeAsk = async (ask, prompt) => {
  try {
    const answer = await ask(prompt)
    return typeof answer === "string" ? answer : null
  } catch { return null }
}

const promptChoice = async (ask, write, heading, options, defaultIndex = 0) => {
  write(`\n${heading}\n`)
  options.forEach((opt, i) => write(`  ${i + 1}) ${opt.label}${i === defaultIndex ? " (default)" : ""}\n`))
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const raw = await safeAsk(ask, `Choose [1-${options.length}] (Enter for ${defaultIndex + 1}): `)
    if (raw === null) return null
    const trimmed = raw.trim()
    if (trimmed === "") return options[defaultIndex].value
    const idx = Number(trimmed)
    if (Number.isInteger(idx) && idx >= 1 && idx <= options.length) return options[idx - 1].value
    const matched = options.find((opt) => String(opt.value).toLowerCase() === trimmed.toLowerCase())
    if (matched !== undefined) return matched.value
    write(`Invalid selection "${trimmed}". Enter 1-${options.length} or press Enter for default.\n`)
  }
  return null
}

const promptYesNo = async (ask, write, question, defaultYes) => {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const raw = await safeAsk(ask, `${question} ${defaultYes ? "[Y/n]" : "[y/N]"}: `)
    if (raw === null) return null
    const lower = raw.trim().toLowerCase()
    if (lower === "") return defaultYes
    if (lower === "y" || lower === "yes") return true
    if (lower === "n" || lower === "no") return false
    write(`Please answer y or n (Enter for ${defaultYes ? "Y" : "N"}).\n`)
  }
  return null
}

export const findHarnessOptInConflicts = (options) => {
  const conflicts = []
  const harnesses = safeOwn(options, "harnesses") && isRecord(options.harnesses) ? options.harnesses : undefined
  if (harnesses === undefined) return conflicts
  for (const id of RUNTIME_HARNESS_IDS) {
    const keys = [id, ...(HARNESS_ACP_RESOLUTION[id]?.configAliases ?? [])]
      .filter((key) => typeof key === "string" && key !== "" && !UNSAFE_KEYS.has(key))
    let seenVal
    let seenKey
    for (const key of keys) {
      if (!safeOwn(harnesses, key)) continue
      const row = harnesses[key]
      if (!isRecord(row) || !safeOwn(row, "optIn") || row.optIn === undefined) continue
      if (typeof row.optIn !== "boolean") {
        conflicts.push(`option harnesses.${key}.optIn must be a boolean`)
        continue
      }
      if (!isCompatibilityHarnessId(id)) continue
      if (seenVal !== undefined && seenVal !== row.optIn) {
        conflicts.push(
          `option harnesses.${key}.optIn conflicts with harnesses.${seenKey}.optIn — set one or make them equal`,
        )
      } else {
        seenVal = row.optIn
        seenKey = key
      }
    }
  }
  return conflicts
}

const mergeHarnessOptions = ({ existingOptions, preset, bridge, granularDenyPolicy, customBins, customOptIns = {}, reset = false }) => {
  if (!reset) {
    const optInConflicts = findHarnessOptInConflicts(existingOptions)
    if (optInConflicts.length > 0) throw new Error(optInConflicts[0])
  }
  const aliasToCanonical = new Map(
    RUNTIME_HARNESS_IDS.flatMap((id) =>
      (HARNESS_ACP_RESOLUTION[id]?.configAliases ?? [])
        .filter((a) => typeof a === "string" && a !== "" && !UNSAFE_KEYS.has(a))
        .map((a) => [a, id]),
    ),
  )
  const merged = {}
  if (granularDenyPolicy === "persist-plain-reject" || preset === "same-provider") merged.granularDenyPolicy = granularDenyPolicy
  const existingHarnesses = safeOwn(existingOptions, "harnesses") && isRecord(existingOptions.harnesses) ? existingOptions.harnesses : {}
  const aliasesFor = new Map(RUNTIME_HARNESS_IDS.map((id) => [id, []]))
  for (const key of Object.keys(existingHarnesses)) {
    const canonical = UNSAFE_KEYS.has(key) ? undefined : aliasToCanonical.get(key)
    if (canonical !== undefined && isRecord(existingHarnesses[key])) aliasesFor.get(canonical).push(existingHarnesses[key])
  }
  const harnesses = {}
  for (const id of RUNTIME_HARNESS_IDS) {
    const resSpec = HARNESS_ACP_RESOLUTION[id]
    const isCompat = isCompatibilityHarnessId(id)
    const row = {}
    const sources = safeOwn(existingHarnesses, id) && isRecord(existingHarnesses[id])
      ? [...aliasesFor.get(id), existingHarnesses[id]]
      : aliasesFor.get(id)
    let hasExistingBridge = false
    if (!reset) {
      if (isCompat) {
        for (const src of sources) {
          if (safeOwn(src, "optIn") && typeof src.optIn === "boolean") row.optIn = src.optIn
        }
      }
      if (preset !== "recommended") {
        const flatVal = typeof resSpec?.optionBin === "string" && safeOwn(existingOptions, resSpec.optionBin) ? existingOptions[resSpec.optionBin] : undefined
        if (typeof flatVal === "string" && flatVal.trim() !== "") row.bin = flatVal
        for (const src of sources) {
          if (safeOwn(src, "bin") && typeof src.bin === "string" && src.bin.trim() !== "") row.bin = src.bin
          if (safeOwn(src, "bridge") && isValidBridgeValue(src.bridge)) hasExistingBridge = true
        }
      }
    }
    if (isCompat && Object.hasOwn(customOptIns, id)) row.optIn = customOptIns[id]
    if (Object.hasOwn(customBins, id)) row.bin = customBins[id]
    if (bridge !== true) {
      const allowCompatBridge =
        row.optIn !== false && (row.optIn === true || typeof row.bin === "string" || (!reset && hasExistingBridge))
      if (!isCompat || allowCompatBridge) row.bridge = bridge
    }
    if (Object.keys(row).length > 0) harnesses[id] = row
  }
  if (Object.keys(harnesses).length > 0) merged.harnesses = harnesses
  return Object.keys(merged).length > 0 ? merged : null
}

const readExistingOptIn = (existingOptions, id) => {
  const existingHarnesses = safeOwn(existingOptions, "harnesses") && isRecord(existingOptions.harnesses) ? existingOptions.harnesses : {}
  const aliases = (HARNESS_ACP_RESOLUTION[id]?.configAliases ?? []).filter((a) => typeof a === "string" && a !== "" && !UNSAFE_KEYS.has(a))
  let value
  for (const key of [...aliases, id]) {
    if (!safeOwn(existingHarnesses, key)) continue
    const row = existingHarnesses[key]
    if (isRecord(row) && safeOwn(row, "optIn") && typeof row.optIn === "boolean") value = row.optIn
  }
  return value
}

const promptCompatOptIns = async (ask, write, existingOptions, reset) => {
  const compatIds = RUNTIME_HARNESS_IDS.filter(isCompatibilityHarnessId)
  if (compatIds.length === 0) return { customOptIns: {} }
  const wantCompat = await promptYesNo(
    ask,
    write,
    `\nConfigure optional compatibility adapters (${compatIds.join(", ")})?`,
    false,
  )
  if (wantCompat === null) return null
  if (!wantCompat) return { customOptIns: {} }
  const customOptIns = {}
  for (const id of compatIds) {
    const label = Object.hasOwn(HARNESS_DIAGNOSTIC_LABELS, id) ? HARNESS_DIAGNOSTIC_LABELS[id] : id
    const provider = Object.hasOwn(HARNESS_PROVIDER_IDS, id) ? HARNESS_PROVIDER_IDS[id] : id
    const current = reset ? undefined : readExistingOptIn(existingOptions, id)
    const defaultYes = current === true
    const hint = current === true ? "current: on" : current === false ? "current: off (explicit)" : "default: off"
    let decided = false
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      const raw = await safeAsk(ask, `  Enable ${label} [${provider}] (${hint})? ${defaultYes ? "[Y/n]" : "[y/N]"}: `)
      if (raw === null) return null
      const lower = raw.trim().toLowerCase()
      if (lower === "") {
        if (current !== undefined) customOptIns[id] = current
        decided = true
        break
      }
      if (lower === "y" || lower === "yes") {
        customOptIns[id] = true
        decided = true
        break
      }
      if (lower === "n" || lower === "no") {
        customOptIns[id] = false
        decided = true
        break
      }
      write(`  Please answer y or n (Enter to keep ${defaultYes ? "Y" : "N"}).\n`)
    }
    if (!decided) return null
  }
  return { customOptIns }
}

const promptCustomOverrides = async (ask, write, detectedHarnesses, resolveExe) => {
  const customBins = {}
  const wantBins = await promptYesNo(ask, write, "\nSet a custom binary override for any Harness?", false)
  if (wantBins === null) return null
  if (!wantBins) return { customBins }
  for (const id of RUNTIME_HARNESS_IDS) {
    const label = Object.hasOwn(HARNESS_DIAGNOSTIC_LABELS, id) ? HARNESS_DIAGNOSTIC_LABELS[id] : id
    const provider = Object.hasOwn(HARNESS_PROVIDER_IDS, id) ? HARNESS_PROVIDER_IDS[id] : id
    let ok = false
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      const raw = await safeAsk(ask, `  ${label} [${provider}] (detected: ${detectedHarnesses[id] ?? "not detected"}) — custom path (Enter to keep): `)
      if (raw === null) return null
      const trimmed = raw.trim()
      if (trimmed === "" || resolveExe(trimmed) !== undefined) {
        if (trimmed !== "") customBins[id] = trimmed
        ok = true
        break
      }
      write(`  Not a regular executable file: ${trimmed}. Try another path or press Enter to keep current.\n`)
    }
    if (!ok) {
      write(`  Too many invalid binary paths for ${label}; cancelling without changes.\n`)
      return null
    }
  }
  return { customBins }
}

export const runInteractiveConfigure = async (ctx) => {
  const { spec, scopeFixed, initialProjectScope, resolveScopeTarget, detectedHarnesses = {}, resolveExe, ask, write } = ctx
  const unpack = (isProject) => {
    const res = resolveScopeTarget(isProject)
    return typeof res === "string"
      ? { configPath: res, existingEntry: ctx.existingEntry, detectedHarnesses, abortReason: undefined }
      : {
          configPath: res.configPath,
          existingEntry: Object.hasOwn(res, "existingEntry") ? res.existingEntry : ctx.existingEntry,
          detectedHarnesses: Object.hasOwn(res, "detectedHarnesses") && isRecord(res.detectedHarnesses)
            ? res.detectedHarnesses
            : detectedHarnesses,
          abortReason: res.abortReason,
        }
  }
  write("hmoc-steward-acp guided configuration (Enter picks default, Ctrl+C cancels)\n")
  let projectScope = Boolean(initialProjectScope)
  if (!scopeFixed) {
    const g = unpack(false)
    const p = unpack(true)
    const picked = await promptChoice(ask, write, "1. Configuration scope:", [{ value: "global", label: `Global config (${g.configPath})` }, { value: "project", label: `Project config (${p.configPath})` }], projectScope ? 1 : 0)
    if (picked === null) return { cancelled: true }
    projectScope = picked === "project"
  }
  const active = unpack(projectScope)
  if (active.abortReason !== undefined) return { cancelled: true, projectScope, configPath: active.configPath, abortReason: active.abortReason }
  const existingOptions = isRecord(active.existingEntry) && isRecord(active.existingEntry.options) ? active.existingEntry.options : {}
  const preset = await promptChoice(ask, write, "Configuration preset:", PRESET_OPTIONS, 0)
  if (preset === null) return { cancelled: true }

  let bridge = preset === "same-provider" ? "same-provider" : true
  let granularDenyPolicy = "explicit-only"
  let customBins = {}
  let customOptIns = {}
  if (preset === "custom") {
    bridge = await promptChoice(ask, write, "Default subagent bridge mode across Harnesses:", BRIDGE_OPTIONS, 0)
    if (bridge === null) return { cancelled: true }
    granularDenyPolicy = await promptChoice(ask, write, "Granular deny persistence policy:", DENY_OPTIONS, 0)
    if (granularDenyPolicy === null) return { cancelled: true }
    const compat = await promptCompatOptIns(ask, write, existingOptions, Boolean(ctx.reset))
    if (compat === null) return { cancelled: true }
    customOptIns = compat.customOptIns
    const overrides = await promptCustomOverrides(ask, write, active.detectedHarnesses, resolveExe)
    if (overrides === null) return { cancelled: true }
    customBins = overrides.customBins
  }

  const configuredOptions = mergeHarnessOptions({ existingOptions, preset, bridge, granularDenyPolicy, customBins, customOptIns, reset: Boolean(ctx.reset) })
  const extra = extraEntryProps(active.existingEntry)
  const existingPkg = typeof active.existingEntry === "string" ? active.existingEntry : isRecord(active.existingEntry) && typeof active.existingEntry.package === "string" ? active.existingEntry.package : undefined
  const projectedPkg = existingPkg !== undefined && familyOfPluginSpec(existingPkg) !== "old" ? existingPkg : spec
  const projectedEntry = configuredOptions === null
    ? (Object.keys(extra).length > 0 ? { ...extra, package: projectedPkg } : projectedPkg)
    : { ...extra, package: projectedPkg, options: configuredOptions }
  write(`\nProjected plugin entry for ${active.configPath}:\n${JSON.stringify(projectedEntry, null, 2)}\n`)
  if ((await promptYesNo(ask, write, `Apply to ${active.configPath}?`, true)) !== true) {
    write("Cancelled. No changes were written.\n")
    return { cancelled: true }
  }
  return { cancelled: false, projectScope, configPath: active.configPath, preset, configuredOptions, projectedEntry }
}
