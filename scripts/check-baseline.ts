import { readFileSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parse as parseJsonc, type ParseError } from "jsonc-parser"
import { z } from "zod"
// MH-28/S-11: tilde expansion, executable probing, realpath and SHA-256 all
// ride the cross-OS seam — this checker re-implements none of them.
import {
  computeFileSha256,
  envVar,
  expandHomePath,
  findExecutable,
  isWindowsPlatform,
  normalizeSpawnArgv,
  pathFor,
  probeExecutableFile,
  realPathOf,
  resolveCrossOsEnv,
  resolveHome,
  type CrossOsEnv,
  type PlatformIo,
} from "../src/cross-os-platform.mjs"

const text = z.string().min(1)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const artifact = z.object({ line: text, version: text, versionOutput: text, platform: text, sha256: digest, realpath: text })
const dependencySchema = z.object({
  "@opencode/plugin": text, "@opencode/client": text, "@opencode/theme": text,
  "@opentui/core": text, "@opentui/solid": text, effect: text, "bun-types": text,
  zod: text, typescript: text, "@typescript/native-preview": text, "solid-js": text,
}).catchall(text)
export const developmentBaselineSchema = z.object({
  schemaVersion: z.literal(1),
  host: z.object({
    binary: text, version: text, source: z.object({
      version: text, tag: text, commit: z.string().regex(/^[a-f0-9]{40}$/), url: z.string().url(), observedAt: text, method: text,
    })
  }),
  runtime: z.object({ bun: text, tsgo: text }),
  artifacts: z.object({
    opencode: artifact.extend({ line: z.literal("opencode-cli") }),
    agy: artifact.extend({ line: z.literal("antigravity-cli") }),
    devin: artifact.extend({ line: z.literal("devin-cli") }),
  }),
  selectedAcp: z.object({
    line: z.literal("antigravity-acp"), version: text, relativeHomePath: text, realpath: text, platform: text, sha256: digest, evidence: text,
    registryCommit: z.string().regex(/^[a-f0-9]{40}$/), archiveSha256: digest,
    companions: z.array(z.object({ name: z.string().regex(/^[a-zA-Z0-9_.-]+$/), realpath: text, sha256: digest })).min(1),
  }),
  dependencies: dependencySchema,
  peerDeclarations: z.record(text, text),
  overrides: z.record(text, z.record(text, text)),
  bundles: z.array(z.object({ name: text, stack: text, versionFrom: text, axes: z.record(text, text) })).min(1),
}).superRefine((manifest, context) => {
  for (const name of ["opencode", "opentui", "zod", "typescript", "bun"]) {
    if (manifest.bundles.filter(bundle => bundle.name === name).length !== 1) context.addIssue({ code: "custom", path: ["bundles"], message: `exactly one stack-${name} baseline is required` })
  }
  for (const bundle of manifest.bundles) {
    for (const dep of [bundle.versionFrom, ...Object.values(bundle.axes)]) {
      if (dep !== "bun" && !manifest.dependencies[dep]) context.addIssue({ code: "custom", path: ["bundles"], message: `unknown dependency axis ${dep}` })
    }
  }
})
export type DevelopmentBaseline = z.infer<typeof developmentBaselineSchema>
type Fact<T> = { kind: "known"; value: T } | { kind: "unknown"; reason: string } | { kind: "skipped"; reason: string }
type Identity = { selected: string; realpath: string; sha256: string; platform: string }
type Executable = { identity: Fact<Identity>; output: Fact<string> }
type Pin = { declared: Fact<string>; lockedDeclaration: Fact<string>; locked: Fact<string>; installed: Fact<string> }
type Bundle = { name: string; verdict: Fact<string>; pin: Fact<Record<string, string>> }
export type Observation = {
  executables: Record<"opencode" | "agy" | "devin" | "tsgo", Executable>
  acp: Fact<Identity>
  acpSelection: Fact<string>
  acpCompanions: Record<string, Fact<Identity>>
  runtime: string
  pins: Record<string, Pin>
  hasAgentSkills: boolean
  bundles: Bundle[]
  source: Fact<string>
  sourceSelected: boolean
  declarations: Record<string, Fact<string>>
  evidence: Fact<string>
}
export type Check = { label: string; status: "aligned" | "blocked" | "unknown" | "skipped"; detail: string; remedy?: string }
export interface BaselineCollectOptions {
  readonly depsOnly?: boolean
  readonly depsRoot?: string
  readonly ctx?: CrossOsEnv
  readonly io?: PlatformIo
  readonly runCommand?: (argv: readonly string[], cwd: string) => string
}
export interface BaselineEvaluateOptions {
  readonly depsOnly?: boolean
  readonly ctx?: CrossOsEnv
}

function attempt<T>(fn: () => T): Fact<T> {
  try { return { kind: "known", value: fn() } }
  catch (error) { return { kind: "unknown", reason: error instanceof Error ? error.message : String(error) } }
}
function json(path: string): unknown {
  const errors: ParseError[] = []
  const value: unknown = parseJsonc(readFileSync(path, "utf8"), errors, { allowTrailingComma: true })
  if (errors.length) throw new Error(`${path}: invalid JSON/JSONC at ${errors[0]?.offset}`)
  return value
}
const COMMAND_TIMEOUT = 5000, COMMAND_MAX_BUFFER = 65536
function defaultRunCommand(argv: readonly string[], cwd: string): string {
  const result = Bun.spawnSync([...argv], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: COMMAND_TIMEOUT, killSignal: "SIGKILL", maxBuffer: COMMAND_MAX_BUFFER })
  if (!result.success) throw new Error(`${argv[0]} failed (exit ${result.exitCode}, signal ${result.signalCode ?? "none"}; ${COMMAND_TIMEOUT}ms timeout / ${COMMAND_MAX_BUFFER}-byte output limit)`)
  return result.stdout.toString().trim()
}
function identity(selected: string, root: string, ctx: CrossOsEnv, io?: PlatformIo): Identity {
  const expanded = expandHomePath(selected, ctx)
  // Route both explicit paths and bare commands through findExecutable so
  // Windows PATHEXT shims (e.g. node_modules/.bin/tsgo -> tsgo.cmd) resolve.
  const search = findExecutable(expanded, root, ctx, { io })
  const found = search.resolved
  if (found === undefined) {
    const first = search.failures[0]
    if (first !== undefined && first.reason !== "missing") {
      throw new Error(`${first.target} is not executable (${first.reason})`, { cause: first.cause })
    }
    throw new Error(`executable not found: ${selected}`)
  }
  const probe = probeExecutableFile(found, ctx, io)
  if (!probe.ok) throw new Error(`${found} is not executable (${probe.reason})`, { cause: probe.cause })
  const realpath = realPathOf(found, ctx, io)
  return { selected: found, realpath, sha256: computeFileSha256(realpath, io), platform: `${ctx.platform}-${ctx.arch}` }
}
function executable(
  selected: string,
  root: string,
  ctx: CrossOsEnv,
  io: PlatformIo | undefined,
  runCommand: (argv: readonly string[], cwd: string) => string,
): Executable {
  const fact = attempt(() => identity(selected, root, ctx, io))
  return {
    identity: fact,
    output: fact.kind === "known"
      ? attempt(() => runCommand(normalizeSpawnArgv([fact.value.realpath, "--version"], ctx, io), root))
      : fact,
  }
}
const packageSchema = z.object({ name: text.optional(), version: text.optional(), dependencies: z.record(text, text).optional(), devDependencies: z.record(text, text).optional(), peerDependencies: z.record(text, text).optional(), overrides: z.record(text, z.union([text, z.record(text, text)])).optional() })
const lockSchema = z.object({ workspaces: z.record(z.string(), packageSchema), packages: z.record(text, z.array(z.unknown())) })
function fromFact<T, U>(fact: Fact<T>, fn: (value: T) => U): Fact<U> {
  return fact.kind === "known" ? attempt(() => fn(fact.value)) : fact
}
function required(value: string | undefined, label: string): string {
  if (!value) throw new Error(`${label} missing`)
  return value
}
function declaration(pkg: z.infer<typeof packageSchema>, name: string): string {
  const prod = pkg.dependencies?.[name]
  const dev = pkg.devDependencies?.[name]
  if (prod && dev && prod !== dev) throw new Error(`${name}: conflicting dependencies/devDependencies (${prod} / ${dev})`)
  return required(prod ?? dev, name)
}
export function collectBaseline(
  root: string,
  manifest: DevelopmentBaseline,
  options: Map<string, string>,
  collectOpts: BaselineCollectOptions = {},
): Observation {
  const ctx = collectOpts.ctx ?? resolveCrossOsEnv()
  const io = collectOpts.io
  const runCommand = collectOpts.runCommand ?? defaultRunCommand
  const depsOnly = collectOpts.depsOnly === true
  const depsRoot = collectOpts.depsRoot ?? root
  const skippedVendor: Fact<Identity> = { kind: "skipped", reason: "--deps-only" }
  const skippedExe: Executable = { identity: skippedVendor, output: { kind: "skipped", reason: "--deps-only" } }
  const pkg = attempt(() => packageSchema.parse(json(join(root, "package.json"))))
  const lock = attempt(() => lockSchema.parse(json(join(root, "bun.lock"))))
  const pins: Record<string, Pin> = {}
  for (const name of Object.keys(manifest.dependencies)) {
    pins[name] = {
      declared: fromFact(pkg, p => declaration(p, name)),
      lockedDeclaration: fromFact(lock, l => {
        const workspace = l.workspaces[""]
        if (!workspace) throw new Error("root lock workspace missing")
        return declaration(workspace, name)
      }),
      locked: fromFact(lock, l => {
        const locator = z.string().parse(l.packages[name]?.[0])
        if (!locator.startsWith(`${name}@`)) throw new Error(`${name}: wrong lock locator ${locator}`)
        return required(locator.slice(name.length + 1), name)
      }),
      installed: attempt(() => {
        const p = packageSchema.parse(json(join(depsRoot, "node_modules", name, "package.json")))
        if (p.name !== name) throw new Error(`wrong installed package name: ${p.name}`)
        return required(p.version, `${name} installed version`)
      }),
    }
  }
  const hasAgentSkills = (() => {
    try { return statSync(join(root, ".agents/skills")).isDirectory() }
    catch { return false }
  })()
  const bundles = hasAgentSkills
    ? manifest.bundles.map(bundle => ({
        name: bundle.name,
        verdict: bundle.versionFrom === "bun"
          ? { kind: "unknown" as const, reason: "UNKNOWN-ECOSYSTEM: Bun runtime is not a lockfile package; runtime/types axes checked separately" }
          : isWindowsPlatform(ctx.platform)
            ? { kind: "skipped" as const, reason: "POSIX stack-freshness.sh skipped on win32; pin axes checked directly" }
            : depsOnly
              ? { kind: "skipped" as const, reason: "--deps-only skips host-local stack source paths/refs; pin axes checked directly" }
              : attempt(() => runCommand(["sh", join(root, ".agents/skills/stack-synthesis/scripts/stack-freshness.sh"), bundle.name, root], root)),
        pin: attempt(() => {
          const body = readFileSync(join(root, ".agents/skills", `stack-${bundle.name}`, "SKILL.md"), "utf8")
          const line = body.split("\n").find(line => line.startsWith("**Pin:**"))
          if (!line) throw new Error("bundle pin line missing")
          return Object.fromEntries([...line.matchAll(/`([^:`]+):([^`]+)`/g)].map(match => [match[1]!, match[2]!]))
        }),
      }))
    : []
  const sourcePath = options.get("source")
  const declarations: Record<string, Fact<string>> = {}
  for (const name of Object.keys(manifest.peerDeclarations)) declarations[`${name} peer declaration`] = fromFact(pkg, p => required(p.peerDependencies?.[name], name))
  for (const [owner, deps] of Object.entries(manifest.overrides)) for (const name of Object.keys(deps)) declarations[`${owner}/${name} override`] = fromFact(pkg, p => {
    const row = p.overrides?.[owner]
    return required(typeof row === "object" ? row[name] : undefined, `${owner}/${name}`)
  })
  const acp: Fact<Identity> = depsOnly
    ? skippedVendor
    : attempt(() =>
        identity(
          options.get("acp") ?? envVar(ctx.env, "AGY_ACP_BIN", ctx.platform) ?? pathFor(ctx.platform).join(resolveHome(ctx), manifest.selectedAcp.relativeHomePath),
          root,
          ctx,
          io,
        ),
      )
  return {
    executables: {
      opencode: depsOnly ? skippedExe : executable(options.get("host") ?? manifest.host.binary, root, ctx, io, runCommand),
      agy: depsOnly ? skippedExe : executable(options.get("agy") ?? "agy", root, ctx, io, runCommand),
      devin: depsOnly ? skippedExe : executable(options.get("devin") ?? envVar(ctx.env, "DEVIN_BIN", ctx.platform) ?? "devin", root, ctx, io, runCommand),
      tsgo: executable(options.get("tsgo") ?? join(depsRoot, "node_modules/.bin/tsgo"), root, ctx, io, runCommand),
    },
    acp,
    acpSelection: attempt(() => {
      const source = readFileSync(join(root, "src/harness-antigravity.ts"), "utf8")
      return required(source.match(/export const ANTIGRAVITY_REGISTRY\s*=\s*{\s*version:\s*"([^"]+)"/)?.[1], "ANTIGRAVITY_REGISTRY.version literal (source syntax may need collector alignment)")
    }),
    acpCompanions: Object.fromEntries(
      manifest.selectedAcp.companions.map(companion => [
        companion.name,
        depsOnly ? skippedVendor : fromFact(acp, selected => identity(join(dirname(selected.realpath), companion.name), root, ctx, io)),
      ]),
    ),
    runtime: Bun.version,
    pins, hasAgentSkills, bundles, declarations,
    sourceSelected: sourcePath !== undefined,
    evidence: depsOnly
      ? { kind: "skipped", reason: "--deps-only" }
      : attempt(() => {
          const selected = manifest.selectedAcp
          const receipt = z.object({ artifactLine: text, version: text, platform: text, registryCommit: text, archive: z.object({ sha256: digest }), members: z.array(z.object({ name: text, realpath: text, sha256: digest })) }).parse(json(resolve(root, selected.evidence)))
          if (receipt.artifactLine !== selected.line || receipt.version !== selected.version || receipt.platform !== selected.platform || receipt.registryCommit !== selected.registryCommit || receipt.archive.sha256 !== selected.archiveSha256) throw new Error("local acquisition evidence does not match selected artifact/archive/registry")
          for (const member of [{ name: "agy_acp_server.par", realpath: selected.realpath, sha256: selected.sha256 }, ...selected.companions]) {
            if (!receipt.members.some(row => row.name === member.name && expandHomePath(row.realpath, ctx) === expandHomePath(member.realpath, ctx) && row.sha256 === member.sha256)) throw new Error(`local acquisition evidence member mismatch: ${member.name}`)
          }
          return "bound local acquisition receipt (not runtime proof)"
        }),
    source: sourcePath ? attempt(() => {
      const path = resolve(root, sourcePath)
      const head = runCommand(["git", "-C", path, "rev-parse", "HEAD"], root)
      const tag = runCommand(["git", "-C", path, "rev-parse", `refs/tags/${manifest.host.source.tag}^{commit}`], root)
      if (tag !== manifest.host.source.commit) throw new Error(`source tag commit differs: ${tag}`)
      if (head !== tag) throw new Error(`source checkout HEAD ${head} differs from selected tag ${tag}`)
      return `tag ${manifest.host.source.tag} = ${tag}; checkout HEAD ${head}; installed-runtime equivalence unverified`
    }) : { kind: "unknown", reason: "optional source mirror not selected; recorded official tag evidence only, not a local exact-tag PASS" },
  }
}

export function evaluateBaseline(
  manifest: DevelopmentBaseline,
  facts: Observation,
  evalOpts: BaselineEvaluateOptions = {},
): Check[] {
  const ctx = evalOpts.ctx ?? resolveCrossOsEnv()
  const depsOnly = evalOpts.depsOnly === true
  const checks: Check[] = []
  const compare = (label: string, expected: string, observed: Fact<string>, remedy: string) => {
    checks.push(
      observed.kind === "skipped"
        ? { label, status: "skipped", detail: `${label}: skipped (${observed.reason})` }
        : observed.kind === "unknown"
          ? { label, status: "unknown", detail: `${label}: unknown (${observed.reason})`, remedy }
          : { label, status: observed.value === expected ? "aligned" : "blocked", detail: `${label}: expected ${expected}, observed ${observed.value}`, ...(observed.value === expected ? {} : { remedy }) },
    )
  }
  const known = (value: string): Fact<string> => ({ kind: "known", value })
  if (facts.sourceSelected) checks.push({ label: "selected source checkout", status: facts.source.kind === "known" ? "aligned" : "blocked", detail: facts.source.kind === "known" ? facts.source.value : facts.source.reason })
  if (!depsOnly) {
    compare("local acquisition evidence", "bound local acquisition receipt (not runtime proof)", facts.evidence, "Restore the required local acquisition receipt and archive/member identity binding; existence is not runtime proof.")
  } else {
    checks.push({ label: "local vendor binaries", status: "skipped", detail: "local vendor binaries (opencode, agy, devin, antigravity-acp) & acquisition receipt: skipped (--deps-only)" })
  }
  for (const [name, expected] of Object.entries(manifest.peerDeclarations)) compare(`${name} peer declaration`, expected, facts.declarations[`${name} peer declaration`] ?? { kind: "unknown", reason: "missing" }, "Restore the approved peer declaration exactly; managed pins are checked independently.")
  for (const [owner, deps] of Object.entries(manifest.overrides)) for (const [name, expected] of Object.entries(deps)) compare(`${owner}/${name} override`, expected, facts.declarations[`${owner}/${name} override`] ?? { kind: "unknown", reason: "missing" }, "Restore the approved nested override declaration exactly.")
  compare("Bun runtime", manifest.runtime.bun, known(facts.runtime), "Select the approved Bun runtime; do not infer runtime from bun-types.")
  compare("tsgo runtime", `Version ${manifest.runtime.tsgo}`, facts.executables.tsgo.output, "Restore the local @typescript/native-preview install; do not use bunx or a global compiler.")
  if (!depsOnly) {
    for (const name of ["opencode", "agy", "devin"] as const) {
      const expected = manifest.artifacts[name]
      const observed = facts.executables[name]
      const remedy = "Stop downstream probes; verify the selected artifact and official version evidence, then explicitly align pins/references/bundles and invalidate prior evidence. Never auto-update."
      compare(`${name} version`, expected.versionOutput, observed.output, remedy)
      const versionPattern = name === "opencode" ? /^opencode v(\S+)$/ : name === "devin" ? /^devin (\S+)(?: .*?)?$/ : /^(\S+)$/
      compare(`${name} detected version`, expected.version, fromFact(observed.output, output => required(output.match(versionPattern)?.[1], "recognized --version output")), remedy)
      for (const key of ["sha256", "platform", "realpath"] as const) {
        const expectedValue = key === "realpath" ? expandHomePath(expected.realpath, ctx) : expected[key]
        compare(`${name} ${key}`, expectedValue, fromFact(observed.identity, i => i[key]), remedy)
      }
    }
  }
  compare("host baseline", manifest.host.version, known(manifest.artifacts.opencode.version), "Correct contradictory approved baseline metadata.")
  compare("host source version", manifest.host.version, known(manifest.host.source.version), "Record evidence for the approved host release tag.")
  compare("host source tag", `v${manifest.host.version}`, known(manifest.host.source.tag), "Record the matching official release tag, not branch HEAD.")
  compare("host source URL", `https://github.com/anomalyco/opencode/tree/v${manifest.host.version}`, known(manifest.host.source.url), "Record the matching official release source URL.")
  for (const [name, expected] of Object.entries(manifest.dependencies)) {
    const pin = facts.pins[name]!
    for (const key of ["declared", "lockedDeclaration", "locked", "installed"] as const) {
      compare(`${name} ${key}`, expected, pin[key], key === "installed" ? "Run bun install --frozen-lockfile only with install authorization." : "Reconcile the approved manifest/package.json/bun.lock pins explicitly; this gate never rewrites them.")
    }
    if (["@opencode/plugin", "@opencode/client", "@opencode/theme"].includes(name)) compare(`${name} host alignment`, manifest.host.version, known(expected), "Align the SDK/client/theme baseline to the selected host release.")
  }
  compare("tsgo package baseline", manifest.runtime.tsgo, known(manifest.dependencies["@typescript/native-preview"] ?? "unknown"), "Keep compiler package and executed compiler provenance separate and aligned.")
  compare("antigravity-acp source selection", manifest.selectedAcp.version, facts.acpSelection, "Align the approved source selection before trusting the candidate; installed is not activated.")
  if (!depsOnly) {
    compare("antigravity-acp sha256", manifest.selectedAcp.sha256, fromFact(facts.acp, i => i.sha256), "Select the approved ACP artifact; agy CLI is not an ACP substitute. Do not install or probe automatically.")
    for (const key of ["platform", "realpath"] as const) {
      const expectedValue = key === "realpath" ? expandHomePath(manifest.selectedAcp.realpath, ctx) : manifest.selectedAcp[key]
      compare(`antigravity-acp ${key}`, expectedValue, fromFact(facts.acp, i => i[key]), "Select the approved ACP artifact identity; never substitute the CLI companion.")
    }
    for (const companion of manifest.selectedAcp.companions) {
      const observed = facts.acpCompanions[companion.name]!
      for (const key of ["sha256", "realpath"] as const) {
        const expectedValue = key === "realpath" ? expandHomePath(companion.realpath, ctx) : companion[key]
        compare(`antigravity-acp ${companion.name} ${key}`, expectedValue, fromFact(observed, i => i[key]), "Restore the approved ACP bundle identity; a matching PAR alone does not attest its helper bytes.")
      }
    }
  }
  if (!facts.hasAgentSkills) {
    for (const bundle of manifest.bundles) {
      checks.push({
        label: `stack-${bundle.name} bundle`,
        status: "skipped",
        detail: `stack-${bundle.name}: skipped (.agents/skills unavailable in this checkout)`,
      })
    }
  } else {
    for (const bundle of manifest.bundles) {
      const observed = facts.bundles.find(row => row.name === bundle.name)!
      const remedy = `Use stack-synthesis REFRESH for stack-${bundle.name}; stale bundle prose is not evidence.`
      if (bundle.versionFrom !== "bun") compare(`stack-${bundle.name} freshness`, "CURRENT", observed.verdict, remedy)
      compare(`stack-${bundle.name} stack`, bundle.stack, fromFact(observed.pin, p => required(p.stack, "stack")), remedy)
      const version = bundle.versionFrom === "bun" ? manifest.runtime.bun : manifest.dependencies[bundle.versionFrom]
      compare(`stack-${bundle.name} version`, version ?? "unknown", fromFact(observed.pin, p => required(p.version, "version")), remedy)
      for (const [axis, dep] of Object.entries(bundle.axes)) compare(`stack-${bundle.name} ${axis}`, dep === "bun" ? manifest.runtime.bun : manifest.dependencies[dep] ?? "unknown", fromFact(observed.pin, p => required(p[axis], axis)), remedy)
    }
  }
  return checks
}

function main() {
  const options = new Map<string, string>()
  let asJson = false
  let depsOnly = false
  let depsRoot: string | undefined
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i]!
    if (arg === "--json") { asJson = true; continue }
    if (arg === "--deps-only") { depsOnly = true; continue }
    if (arg === "--deps-root") {
      const value = process.argv[++i]
      if (!value || value.startsWith("--") || depsRoot !== undefined) throw new Error("missing or duplicate value: --deps-root")
      depsRoot = resolve(value)
      continue
    }
    if (!["--root", "--host", "--tsgo", "--agy", "--devin", "--acp", "--source"].includes(arg)) throw new Error(`unknown argument: ${arg}`)
    const value = process.argv[++i]
    if (!value || value.startsWith("--") || options.has(arg.slice(2))) throw new Error(`missing or duplicate value: ${arg}`)
    options.set(arg.slice(2), value)
  }
  const root = resolve(options.get("root") ?? dirname(dirname(fileURLToPath(import.meta.url))))
  const manifest = developmentBaselineSchema.parse(json(join(root, "scripts/development-baseline.json")))
  const facts = collectBaseline(root, manifest, options, { depsOnly, depsRoot })
  const checks = evaluateBaseline(manifest, facts, { depsOnly })
  const aligned = checks.every(check => check.status === "aligned" || check.status === "skipped")
  const notes = [
    "Alignment only: no compatibility, protocol, catalog, serving-setting, platform-support or UAT proof.",
    "Identity platform is the collector execution platform/architecture; artifact target comes from the recorded digest-scoped witness, not a new cross-platform inspection.",
    `OpenCode recorded official source evidence: ${manifest.host.source.tag} ${manifest.host.source.commit} (${manifest.host.source.url}); not revalidated over the network.`,
    `Source mirror: ${facts.source.kind === "known" ? facts.source.value : `unknown (${facts.source.reason})`}`,
    `Foreign source verification: unknown (recorded evidence ${manifest.selectedAcp.evidence}; no network or engine contact).`,
    `Selected ${manifest.selectedAcp.line}: recorded version ${manifest.selectedAcp.version}; version not executed/observed by this gate; agy CLI is a separate artifact line. Available official update is unknown offline.`,
    "Bun runtime lockfile freshness: UNKNOWN-ECOSYSTEM (runtime is not a package); stack-bun uses the bun-types lockfile key and a separate runtime axis.",
    ...(depsRoot === undefined || depsRoot === root ? [] : [`Dependency tree: ${depsRoot} (installed package versions and default tsgo); source authority: ${root} (manifest, package.json, bun.lock, stack bundles, source).`]),
    ...(depsOnly ? ["Deps-only mode (--deps-only): local vendor binary identities (opencode, agy, devin, antigravity-acp) and acquisition receipts were skipped."] : []),
    ...(facts.hasAgentSkills ? [] : ["Stack skill bundles: skipped (.agents/skills unavailable in this checkout; freshness and pin checks require a dev checkout)."]),
  ]
  if (asJson) console.log(JSON.stringify({ status: aligned ? "aligned" : "blocked", root, checks, facts, notes }, null, 2))
  else {
    console.log(`Development baseline: ${aligned ? "ALIGNED" : "BLOCKED"}`)
    for (const check of checks) console.log(`${check.status.toUpperCase()} ${check.detail}${check.remedy ? `\n  Remedy: ${check.remedy}` : ""}`)
    console.log(JSON.stringify({ executables: facts.executables, acp: facts.acp }, null, 2))
    console.log(notes.join("\n"))
  }
  process.exitCode = aligned ? 0 : 1
}

if (import.meta.main) {
  try { main() }
  catch (error) {
    console.error(`Development baseline BLOCKED: ${error instanceof Error ? error.message : String(error)}\nRemedy: restore valid baseline inputs/arguments; no pins were rewritten.`)
    process.exitCode = 1
  }
}
