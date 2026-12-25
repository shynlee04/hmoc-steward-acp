import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { readArtifactIdentity, realPathOf } from "../src/cross-os-platform"
import { qualificationVerifierFor } from "../src/harnesses/registry"
import { antigravityProfile } from "../src/harness-antigravity"
import { claudeAcpProfile, type HarnessProfile } from "../src/harness-profile"
import { buildSyntheticTrustedQualification } from "./support/acp-v2-70-peers"
import { BINDING_PREFIX, readSessionBindingDocument, type NativeDelegationStore } from "../src/opencode/provider-adapter"
import { sameArtifactIdentity } from "../src/opencode/runtime/engine-policy"
import {
  cleanupTrackedDirs,
  collectStreamParts,
  makeAllowPermissionBridge,
  makeCellarTurnCalls,
  makeMemoryStore,
  makePlanScope,
  makeTestDriver,
  readWireMessages,
  readWireMethods,
  writeForkCapableAcpBin,
} from "./support/acp-v2-62-cross-os-helpers"
import { isRecord } from "./support/acp-v2-62-pool-helpers"

const cleanups: Array<() => void | Promise<void>> = []
const trackedDirs: string[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  cleanupTrackedDirs(trackedDirs)
})

const makeScratch = (label: string): string => {
  const dir = realPathOf(mkdtempSync(join(tmpdir(), `t62b-gov-${label}-`)))
  trackedDirs.push(dir)
  return dir
}

const initClientFsFromWire = (wireLog: string): { readonly readTextFile?: unknown; readonly writeTextFile?: unknown } | undefined => {
  const init = readWireMessages(wireLog).find((msg) => msg["method"] === "initialize")
  const params = init !== undefined && isRecord(init["params"]) ? init["params"] : undefined
  const caps = params !== undefined && isRecord(params["clientCapabilities"]) ? params["clientCapabilities"] : undefined
  const fs = caps !== undefined && isRecord(caps["fs"]) ? caps["fs"] : undefined
  return fs === undefined ? undefined : { readTextFile: fs["readTextFile"], writeTextFile: fs["writeTextFile"] }
}

const setModeIdsFromWire = (wireLog: string): string[] =>
  readWireMessages(wireLog)
    .filter((msg) => msg["method"] === "session/set_mode")
    .flatMap((msg) => {
      const params = isRecord(msg["params"]) ? msg["params"] : undefined
      return params !== undefined && typeof params["modeId"] === "string" ? [params["modeId"]] : []
    })

describe("ACP-V2-62 Pass 1 B: governed upgrade provenance, pre-spawn refusal, policy qualification, and journal timing", () => {
  test("1. never carries stale pin.version onto changed bytes/realpath (incl. node same-hash): missing/blank agentInfo.version refuses unverified-version-change, fresh proof succeeds", async () => {
    const dir = makeScratch("stale-ver")
    const cellar = join(dir, ".linuxbrew", "Cellar", "agy")
    const v1Bin = join(cellar, "1.5.24", "bin", "agy")
    const linkBin = join(dir, "bin", "agy")
    mkdirSync(dirname(linkBin), { recursive: true })
    writeForkCapableAcpBin(v1Bin, { agentVersion: "1.5.24", wireLog: join(dir, "w1.ndjson") })
    symlinkSync(v1Bin, linkBin)

    const hashV1 = readArtifactIdentity(linkBin).sha256
    const store = makeMemoryStore()
    const parentID = "ses_parent_ver"
    const sid = "ses_child_ver"
    const provider = antigravityProfile.provider

    const d1 = makeTestDriver({ profile: antigravityProfile, cwd: dir, storage: store, bin: linkBin, parentID }, cleanups)
    const r1 = await collectStreamParts((await d1.doStream(makeCellarTurnCalls(provider, sid, parentID, "").turn1)).stream)
    expect(r1.errorText).toBe("")
    await d1.close()
    const savedV1 = structuredClone(store.map.get(`${BINDING_PREFIX}${sid}`))
    const calls = makeCellarTurnCalls(provider, sid, parentID, r1.text)

    // Missing and blank agentInfo.version on changed cellar bytes must refuse unverified-version-change (never fall back to stale pin.version).
    for (const variant of [
      { label: "missing", version: undefined, slot: "1.5.25" },
      { label: "blank", version: "   ", slot: "1.5.26" },
    ]) {
      const nextBin = join(cellar, variant.slot, "bin", "agy")
      const nextLog = join(dir, `w-${variant.label}.ndjson`)
      writeForkCapableAcpBin(nextBin, { agentVersion: variant.version, wireLog: nextLog, salt: `salt-${variant.label}` })
      unlinkSync(linkBin)
      symlinkSync(nextBin, linkBin)
      const caseStore = makeMemoryStore()
      const events: Record<string, unknown>[] = []
      caseStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedV1))
      const d = makeTestDriver({ profile: antigravityProfile, cwd: dir, storage: caseStore, bin: linkBin, parentID, bridgeJournal: (e) => events.push(e) }, cleanups)
      const res = await collectStreamParts((await d.doStream(calls.cont)).stream)
      expect(res.errorText, variant.label).toContain("refusing unverified version change")
      expect(readWireMethods(nextLog), variant.label).not.toContain("session/load")
      expect(events.some((e) => e["event"] === "harness-policy-upgraded"), variant.label).toBe(false)
      const stored = readSessionBindingDocument(caseStore.map.get(`${BINDING_PREFIX}${sid}`))
      expect(stored.kind).toBe("ok")
      if (stored.kind === "ok" && stored.binding.kind === "owned-trajectory") {
        expect(stored.binding.harnessPolicy?.acpBinary.sha256).toBe(hashV1)
        expect(stored.binding.harnessPolicy?.upgradedFrom).toBeUndefined()
      }
      await d.close()
    }

    // Node same-hash cellar transition (nvm v22.14.0 -> v22.14.1, byte-identical script):
    // missing agentInfo.version must STILL refuse unverified-version-change, while fresh agentInfo.version succeeds.
    const nvmRoot = join(dir, ".nvm", "versions", "node")
    const nodeV1 = join(nvmRoot, "v22.14.0", "lib", "node_modules", "@agentclientprotocol", "claude-agent-acp", "dist", "index.js")
    const nodeV2 = join(nvmRoot, "v22.14.1", "lib", "node_modules", "@agentclientprotocol", "claude-agent-acp", "dist", "index.js")
    const nodeLink = join(dir, "bin", "claude-agent-acp")
    const nodeWire = join(dir, "node-wire.ndjson")
    const dynamicScript = [
      `#!${process.execPath}`,
      `import { appendFileSync, readFileSync, existsSync } from "node:fs"`,
      `import { createInterface } from "node:readline"`,
      `const log = (e) => appendFileSync(${JSON.stringify(nodeWire)}, JSON.stringify(e) + "\\n")`,
      `const send = (m) => { log({ direction: "out", msg: m }); process.stdout.write(JSON.stringify(m) + "\\n") }`,
      `const verFile = ${JSON.stringify(join(dir, "node-agent-version.txt"))}`,
      `let seq = 0`,
      `createInterface({ input: process.stdin }).on("line", (line) => {`,
      `  if (!line.trim()) return`,
      `  const msg = JSON.parse(line); log({ direction: "in", msg })`,
      `  if (msg.method === "initialize") {`,
      `    const ver = existsSync(verFile) ? readFileSync(verFile, "utf8") : undefined`,
      `    const info = ver === "__OMIT__" || ver === undefined ? { name: "claude-acp" } : { name: "claude-acp", version: ver }`,
      `    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: info } }); return`,
      `  }`,
      `  if (msg.method === "session/new") { send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "nses_" + (++seq), modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "plan" }] }, configOptions: [] } }); return }`,
      `  if (msg.method === "session/load") { send({ jsonrpc: "2.0", id: msg.id, result: { modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "plan" }] }, configOptions: [] } }); return }`,
      `  if (msg.method === "session/prompt") { send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params?.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "node-ok" } } } }); send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }); return }`,
      `  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} })`,
      `})`,
      "",
    ].join("\n")
    mkdirSync(dirname(nodeV1), { recursive: true })
    mkdirSync(dirname(nodeV2), { recursive: true })
    writeFileSync(nodeV1, dynamicScript, { mode: 0o755 })
    writeFileSync(nodeV2, dynamicScript, { mode: 0o755 })
    chmodSync(nodeV1, 0o755)
    chmodSync(nodeV2, 0o755)
    symlinkSync(nodeV1, nodeLink)
    writeFileSync(join(dir, "node-agent-version.txt"), "0.118.1")

    const nodeHash = readArtifactIdentity(nodeV1).sha256
    expect(readArtifactIdentity(nodeV2).sha256).toBe(nodeHash)

    const nStore = makeMemoryStore()
    const nSid = "ses_node_samehash"
    const nParent = "ses_parent_node"
    const nd1 = makeTestDriver({ profile: claudeAcpProfile, cwd: dir, storage: nStore, bin: nodeLink, parentID: nParent }, cleanups)
    const nr1 = await collectStreamParts((await nd1.doStream(makeCellarTurnCalls(claudeAcpProfile.provider, nSid, nParent, "").turn1)).stream)
    expect(nr1.errorText).toBe("")
    await nd1.close()
    const savedNodeV1 = structuredClone(nStore.map.get(`${BINDING_PREFIX}${nSid}`))
    const nCalls = makeCellarTurnCalls(claudeAcpProfile.provider, nSid, nParent, nr1.text)

    unlinkSync(nodeLink)
    symlinkSync(nodeV2, nodeLink)

    // Missing agentInfo.version on node same-hash transition -> refuses unverified-version-change.
    writeFileSync(join(dir, "node-agent-version.txt"), "__OMIT__")
    const nMissStore = makeMemoryStore()
    nMissStore.map.set(`${BINDING_PREFIX}${nSid}`, structuredClone(savedNodeV1))
    const ndMiss = makeTestDriver({ profile: claudeAcpProfile, cwd: dir, storage: nMissStore, bin: nodeLink, parentID: nParent }, cleanups)
    const nrMiss = await collectStreamParts((await ndMiss.doStream(nCalls.cont)).stream)
    expect(nrMiss.errorText).toContain("refusing unverified version change")
    await ndMiss.close()

    // Fresh agentInfo.version ("0.118.1") on node same-hash same-major transition -> succeeds and records upgradedFrom.
    writeFileSync(join(dir, "node-agent-version.txt"), "0.118.1")
    const nOkStore = makeMemoryStore()
    const nOkJournal: Record<string, unknown>[] = []
    nOkStore.map.set(`${BINDING_PREFIX}${nSid}`, structuredClone(savedNodeV1))
    const ndOk = makeTestDriver({ profile: claudeAcpProfile, cwd: dir, storage: nOkStore, bin: nodeLink, parentID: nParent, bridgeJournal: (e) => nOkJournal.push(e) }, cleanups)
    const nrOk = await collectStreamParts((await ndOk.doStream(nCalls.cont)).stream)
    expect(nrOk.errorText).toBe("")
    expect(nOkJournal.filter((e) => e["event"] === "harness-policy-upgraded")).toHaveLength(1)
    const nAfter = readSessionBindingDocument(nOkStore.map.get(`${BINDING_PREFIX}${nSid}`))
    expect(nAfter.kind).toBe("ok")
    if (nAfter.kind === "ok" && nAfter.binding.kind === "owned-trajectory") {
      expect(nAfter.binding.harnessPolicy?.acpBinary.realpath).toBe(realPathOf(nodeV2))
      expect(nAfter.binding.harnessPolicy?.upgradedFrom?.sha256).toBe(nodeHash)
    }
    await ndOk.close()
  })

  test("2. production claude withdraws client-fs; synthetic qualified harness enforces stale V1 refusal, fresh V2 qualification, and same-path major-bump pre-spawn refusal", async () => {
    const dir = makeScratch("client-fs-stamp")
    const syntheticFsProfile: HarnessProfile = {
      ...claudeAcpProfile,
      id: "synthetic-fs",
      provider: "synthetic-fs",
      historicalProviders: [],
      internalAgent: "synthetic-fs-delegate",
      options: { bin: "synthetic_fs_bin" },
      launch: {
        ...claudeAcpProfile.launch,
        envOverride: "SYNTHETIC_FS_BIN",
        envOverrideAliases: [],
        acpVersion: "0.118.1",
        acpPackage: "@synthetic/fs-acp",
        defaultCommand: "synthetic-fs-acp",
        argv: (bin) => [bin],
      },
      observation: { tool: "synthetic-fs-observation", metaKey: "synthetic-fs", permissionPrefix: "synthetic-fs-" },
    }
    const mkPkg = (
      ver: string,
      wireLog: string,
      agentVersion?: string,
      pkg: { readonly name: string; readonly binName: string } = { name: "@synthetic/fs-acp", binName: "synthetic-fs-acp" },
    ) => {
      const pkgRoot = join(dir, "opt", "homebrew", "Cellar", pkg.binName, ver, "libexec", "lib", "node_modules", ...pkg.name.split("/"))
      const bin = join(pkgRoot, "dist", "index.js")
      writeForkCapableAcpBin(bin, { agentVersion, wireLog, agentName: pkg.binName, salt: `cfs-${pkg.binName}-${ver}-${agentVersion ?? "omit"}` })
      writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({ name: pkg.name, version: ver, bin: { [pkg.binName]: "./dist/index.js" } }))
      return bin
    }

    // Production claude-acp carries zero receipts even on valid cellar packages.
    expect(qualificationVerifierFor(claudeAcpProfile.id)?.receiptCount).toBe(0)

    const v1Log = join(dir, "cfs-v1.ndjson")
    const v2StaleLog = join(dir, "cfs-v2-stale.ndjson")
    const v2FreshLog = join(dir, "cfs-v2-fresh.ndjson")
    const binV1 = mkPkg("0.118.1", v1Log, "0.118.1")
    const binV2Omit = mkPkg("0.118.2", v2StaleLog, undefined)
    const link = join(dir, "opt", "homebrew", "bin", "synthetic-fs-acp")
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(binV1, link)

    const planScope = makePlanScope(dir)
    const planRules = planScope.kind === "resolved" ? planScope.rules : []
    const makeTrustedFor = (targetBin: string, version: string, mode: string, rules = planRules, independentChannels: readonly string[] = ["vendor-plan-mode"]) =>
      buildSyntheticTrustedQualification({
        harnessId: syntheticFsProfile.id,
        dialectId: syntheticFsProfile.dialect.id,
        version,
        executableSha256: readArtifactIdentity(realPathOf(targetBin)).sha256,
        resolvedBin: realPathOf(targetBin),
        argv: [realPathOf(targetBin)],
        cwd: dir,
        effectiveMode: mode,
        rules,
        independentChannels,
        actions: [["read", "ask"], ["read", "deny"], ["edit", "ask"], ["edit", "deny"]],
      })

    const trustedV1 = makeTrustedFor(binV1, "0.118.1", "plan")

    const store = makeMemoryStore()
    const parentID = "ses_parent_cfs"
    const sid = "ses_child_cfs"
    const d1 = makeTestDriver({
      profile: syntheticFsProfile,
      cwd: dir,
      storage: store,
      bin: link,
      parentID,
      scope: planScope,
      permissionBridge: makeAllowPermissionBridge(),
      qualificationVerifier: trustedV1.verifier,
      qualificationEnv: trustedV1.qualificationEnv,
    }, cleanups)
    const r1 = await collectStreamParts((await d1.doStream(makeCellarTurnCalls(syntheticFsProfile.provider, sid, parentID, "", "plan").turn1)).stream)
    expect(r1.errorText).toBe("")
    expect(initClientFsFromWire(v1Log)).toEqual({ readTextFile: true, writeTextFile: true })
    await d1.close()
    const savedV1 = structuredClone(store.map.get(`${BINDING_PREFIX}${sid}`))
    const hashV1 = readArtifactIdentity(binV1).sha256

    // 2a. Stale V1 receipt on upgraded V2 binary with omitted agentInfo.version:
    // never reuses stale V1 version or fs proof -> fs:false and refuses unverified-version-change.
    unlinkSync(link)
    symlinkSync(binV2Omit, link)
    const staleStore = makeMemoryStore()
    staleStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedV1))
    const dStale = makeTestDriver({
      profile: syntheticFsProfile,
      cwd: dir,
      storage: staleStore,
      bin: link,
      parentID,
      scope: planScope,
      permissionBridge: makeAllowPermissionBridge(),
      qualificationVerifier: trustedV1.verifier,
      qualificationEnv: trustedV1.qualificationEnv,
    }, cleanups)
    const rStale = await collectStreamParts((await dStale.doStream(makeCellarTurnCalls(syntheticFsProfile.provider, sid, parentID, r1.text, "plan").cont)).stream)
    expect(rStale.errorText).toContain("refusing unverified version change")
    expect(initClientFsFromWire(v2StaleLog)).toEqual({ readTextFile: false, writeTextFile: false })
    await dStale.close()

    // 2b. Fresh trusted V2 QualificationReceipt on V2 binary with omitted agentInfo.version:
    // supplies verified "0.118.2" proof, qualifies clientCapabilities.fs, and persists upgradedFrom.
    const binV2Fresh = mkPkg("0.118.2", v2FreshLog, undefined)
    unlinkSync(link)
    symlinkSync(binV2Fresh, link)
    const trustedV2 = makeTrustedFor(binV2Fresh, "0.118.2", "plan")
    const d2 = makeTestDriver({
      profile: syntheticFsProfile,
      cwd: dir,
      storage: store,
      bin: link,
      parentID,
      scope: planScope,
      permissionBridge: makeAllowPermissionBridge(),
      qualificationVerifier: trustedV2.verifier,
      qualificationEnv: trustedV2.qualificationEnv,
    }, cleanups)
    const r2 = await collectStreamParts((await d2.doStream(makeCellarTurnCalls(syntheticFsProfile.provider, sid, parentID, r1.text, "plan").cont)).stream)
    expect(r2.errorText).toBe("")
    expect(initClientFsFromWire(v2FreshLog)).toEqual({ readTextFile: true, writeTextFile: true })
    const afterFresh = readSessionBindingDocument(store.map.get(`${BINDING_PREFIX}${sid}`))
    expect(afterFresh.kind).toBe("ok")
    if (afterFresh.kind === "ok" && afterFresh.binding.kind === "owned-trajectory") {
      expect(afterFresh.binding.harnessPolicy?.version).toBe("0.118.2")
      expect(afterFresh.binding.harnessPolicy?.upgradedFrom?.sha256).toBe(hashV1)
    }
    await d2.close()

    // 2c. Same-path (non-cellar) major bump proven by fresh trusted receipt refuses before initialize.
    const sameDir = join(dir, "direct-pkg")
    const sameBin = join(sameDir, "dist", "index.js")
    const sameLog1 = join(dir, "same-1.ndjson")
    const sameLogMajor = join(dir, "same-major.ndjson")
    writeForkCapableAcpBin(sameBin, { agentVersion: "0.118.1", wireLog: sameLog1, agentName: "synthetic-fs", salt: "same-1" })
    writeFileSync(join(sameDir, "package.json"), JSON.stringify({ name: "@synthetic/fs-acp", version: "0.118.1", bin: { "synthetic-fs-acp": "./dist/index.js" } }))
    const openRules = [{ action: "*", resource: "*", effect: "allow" as const }]
    const trustedSameV1 = makeTrustedFor(sameBin, "0.118.1", "default", openRules, [])
    const sameStore = makeMemoryStore()
    const dSame1 = makeTestDriver({
      profile: syntheticFsProfile, cwd: dir, storage: sameStore, bin: sameBin, parentID,
      qualificationVerifier: trustedSameV1.verifier,
      qualificationEnv: trustedSameV1.qualificationEnv,
    }, cleanups)
    const rSame1 = await collectStreamParts((await dSame1.doStream(makeCellarTurnCalls(syntheticFsProfile.provider, "ses_same_maj", parentID, "").turn1)).stream)
    expect(rSame1.errorText).toBe("")
    await dSame1.close()

    writeForkCapableAcpBin(sameBin, { agentVersion: "1.0.0", wireLog: sameLogMajor, agentName: "synthetic-fs", salt: "same-major" })
    writeFileSync(join(sameDir, "package.json"), JSON.stringify({ name: "@synthetic/fs-acp", version: "1.0.0", bin: { "synthetic-fs-acp": "./dist/index.js" } }))
    const trustedSameMajor = makeTrustedFor(sameBin, "1.0.0", "default", openRules, [])
    const dSameMajor = makeTestDriver({
      profile: syntheticFsProfile, cwd: dir, storage: sameStore, bin: sameBin, parentID,
      qualificationVerifier: trustedSameMajor.verifier,
      qualificationEnv: trustedSameMajor.qualificationEnv,
    }, cleanups)
    const rSameMajor = await collectStreamParts((await dSameMajor.doStream(makeCellarTurnCalls(syntheticFsProfile.provider, "ses_same_maj", parentID, rSame1.text).cont)).stream)
    expect(rSameMajor.errorText).toContain("major-version bump")
    expect(readWireMethods(sameLogMajor)).toEqual([])
    await dSameMajor.close()

    // 2d. sameArtifactIdentity folds win32 case/separators while keeping POSIX case-exact.
    const winA = { path: "C:\\NVM\\v22.14.0\\bin\\cli.cmd", realpath: "C:\\NVM\\v22.14.0\\dist\\Index.JS", sha256: "a".repeat(64), dependencies: [] }
    const winB = { path: "c:/nvm/v22.14.0/bin/cli.cmd", realpath: "c:/nvm/v22.14.0/dist/index.js", sha256: "a".repeat(64), dependencies: [] }
    expect(sameArtifactIdentity(winA, winB, "win32")).toBe(true)
    expect(sameArtifactIdentity(winA, winB, "linux")).toBe(false)
  })

  test("3. known disallowed pinned cellar major leap (nvm node v22->v24 same-hash and changed-hash) refuses before initialize with zero spawns", async () => {
    const dir = makeScratch("node-major")
    const nvmRoot = join(dir, ".nvm", "versions", "node")
    const nodeV22 = join(nvmRoot, "v22.14.0", "lib", "node_modules", "@agentclientprotocol", "claude-agent-acp", "dist", "index.js")
    const nodeV24 = join(nvmRoot, "v24.0.0", "lib", "node_modules", "@agentclientprotocol", "claude-agent-acp", "dist", "index.js")
    const link = join(dir, "bin", "claude-agent-acp")
    mkdirSync(dirname(link), { recursive: true })
    const logV22 = join(dir, "v22.ndjson")
    const logV24 = join(dir, "v24.ndjson")
    writeForkCapableAcpBin(nodeV22, { agentVersion: "0.118.1", wireLog: logV22, agentName: "claude-acp" })
    // Copy exact bytes first to prove same-hash v22->v24 refuses pre-spawn with zero initialize.
    mkdirSync(dirname(nodeV24), { recursive: true })
    writeFileSync(nodeV24, readFileSync(nodeV22), { mode: 0o755 })
    chmodSync(nodeV24, 0o755)
    symlinkSync(nodeV22, link)

    const store = makeMemoryStore()
    const parentID = "ses_parent_nmaj"
    const sid = "ses_child_nmaj"
    const d1 = makeTestDriver({ profile: claudeAcpProfile, cwd: dir, storage: store, bin: link, parentID }, cleanups)
    const r1 = await collectStreamParts((await d1.doStream(makeCellarTurnCalls(claudeAcpProfile.provider, sid, parentID, "").turn1)).stream)
    expect(r1.errorText).toBe("")
    await d1.close()

    const saved = structuredClone(store.map.get(`${BINDING_PREFIX}${sid}`))
    const calls = makeCellarTurnCalls(claudeAcpProfile.provider, sid, parentID, r1.text)
    const beforeLog22 = readWireMethods(logV22).length

    unlinkSync(link)
    symlinkSync(nodeV24, link)
    const dSameHash = makeTestDriver({ profile: claudeAcpProfile, cwd: dir, storage: store, bin: link, parentID }, cleanups)
    const rSameHash = await collectStreamParts((await dSameHash.doStream(calls.cont)).stream)
    expect(rSameHash.errorText).toContain("major-version bump")
    expect(readWireMethods(logV22).slice(beforeLog22)).toEqual([])
    await dSameHash.close()

    // Changed-hash v22->v24 also refuses pre-spawn with zero initialize.
    writeForkCapableAcpBin(nodeV24, { agentVersion: "0.118.2", wireLog: logV24, agentName: "claude-acp", salt: "v24-changed" })
    const store2 = makeMemoryStore()
    store2.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(saved))
    const dChanged = makeTestDriver({ profile: claudeAcpProfile, cwd: dir, storage: store2, bin: link, parentID }, cleanups)
    const rChanged = await collectStreamParts((await dChanged.doStream(calls.cont)).stream)
    expect(rChanged.errorText).toContain("major-version bump")
    expect(readWireMethods(logV24)).toEqual([])
    await dChanged.close()
  })

  test("4. plan continuation persists upgradedFrom, enforces plan mode, checks explicit evidence, and journals harness-policy-upgraded only after live checks and persistence", async () => {
    const dir = makeScratch("plan-cont")
    const cellar = join(dir, ".linuxbrew", "Cellar", "agy")
    const v1Bin = join(cellar, "1.5.24", "bin", "agy")
    const v2OkBin = join(cellar, "1.5.25", "bin", "agy")
    const v2NoPlanBin = join(cellar, "1.5.26", "bin", "agy")
    const v2RejectModeBin = join(cellar, "1.5.27", "bin", "agy")
    const link = join(dir, "bin", "agy")
    mkdirSync(dirname(link), { recursive: true })
    const logV1 = join(dir, "p1.ndjson")
    const logV2Ok = join(dir, "p2-ok.ndjson")
    const logV2NoPlan = join(dir, "p2-noplan.ndjson")
    const logV2Reject = join(dir, "p2-reject.ndjson")
    writeForkCapableAcpBin(v1Bin, { agentVersion: "1.5.24", wireLog: logV1 })
    writeForkCapableAcpBin(v2OkBin, { agentVersion: "1.5.25", wireLog: logV2Ok })
    writeForkCapableAcpBin(v2NoPlanBin, { agentVersion: "1.5.26", wireLog: logV2NoPlan, availableModes: ["default"] })
    writeForkCapableAcpBin(v2RejectModeBin, { agentVersion: "1.5.27", wireLog: logV2Reject, rejectSetMode: true })
    symlinkSync(v1Bin, link)

    const idV1 = readArtifactIdentity(link)
    const idV2Ok = readArtifactIdentity(v2OkBin)
    const planScope = makePlanScope(dir)
    const permBridge = makeAllowPermissionBridge()
    const parentID = "ses_parent_plan"
    const sid = "ses_child_plan"
    const provider = antigravityProfile.provider

    const store = makeMemoryStore()
    const d1 = makeTestDriver({
      profile: antigravityProfile, cwd: dir, storage: store, bin: link, parentID,
      scope: planScope, permissionBridge: permBridge,
    }, cleanups)
    const r1 = await collectStreamParts((await d1.doStream(makeCellarTurnCalls(provider, sid, parentID, "", "plan").turn1)).stream)
    expect(r1.errorText).toBe("")
    expect(setModeIdsFromWire(logV1)).toContain("plan")
    await d1.close()

    const savedPlanV1 = structuredClone(store.map.get(`${BINDING_PREFIX}${sid}`))
    const calls = makeCellarTurnCalls(provider, sid, parentID, r1.text, "plan")

    // 4a. Qualifying plan continuation persists upgradedFrom, enforces session/set_mode("plan"), and journals once.
    unlinkSync(link)
    symlinkSync(v2OkBin, link)
    const okStore = makeMemoryStore()
    const okEvents: Record<string, unknown>[] = []
    okStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedPlanV1))
    const dOk = makeTestDriver({
      profile: antigravityProfile, cwd: dir, storage: okStore, bin: link, parentID,
      scope: planScope, permissionBridge: permBridge, bridgeJournal: (e) => okEvents.push(e),
    }, cleanups)
    const rOk = await collectStreamParts((await dOk.doStream(calls.cont)).stream)
    expect(rOk.errorText).toBe("")
    expect(setModeIdsFromWire(logV2Ok)).toContain("plan")
    expect(okEvents.filter((e) => e["event"] === "harness-policy-upgraded")).toHaveLength(1)
    const persistedOk = readSessionBindingDocument(okStore.map.get(`${BINDING_PREFIX}${sid}`))
    expect(persistedOk.kind).toBe("ok")
    if (persistedOk.kind === "ok" && persistedOk.binding.kind === "owned-trajectory") {
      expect(persistedOk.binding.harnessPolicy?.acpBinary.sha256).toBe(idV2Ok.sha256)
      expect(persistedOk.binding.harnessPolicy?.upgradedFrom?.sha256).toBe(idV1.sha256)
      expect(persistedOk.binding.harnessPolicy?.upgradedFrom?.version).toBe("1.5.24")
    }
    await dOk.close()

    // 4b. Explicit harnessPolicyEvidence pinned to V1 refuses plan upgrade (even though profile.harnessOwnedPolicy === true), no journal/no upgraded pin.
    const evMismatchStore = makeMemoryStore()
    const evMismatchEvents: Record<string, unknown>[] = []
    evMismatchStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedPlanV1))
    const dEvBad = makeTestDriver({
      profile: antigravityProfile, cwd: dir, storage: evMismatchStore, bin: link, parentID,
      scope: planScope, permissionBridge: permBridge,
      harnessPolicyEvidence: { harness: "antigravity", acpBinary: idV1, evidence: "stale-v1-explicit-evidence" },
      bridgeJournal: (e) => evMismatchEvents.push(e),
    }, cleanups)
    const rEvBad = await collectStreamParts((await dEvBad.doStream(calls.cont)).stream)
    expect(rEvBad.errorText).toContain("cannot re-qualify")
    expect(evMismatchEvents.some((e) => e["event"] === "harness-policy-upgraded")).toBe(false)
    const afterEvBad = readSessionBindingDocument(evMismatchStore.map.get(`${BINDING_PREFIX}${sid}`))
    if (afterEvBad.kind === "ok" && afterEvBad.binding.kind === "owned-trajectory") {
      expect(afterEvBad.binding.harnessPolicy?.acpBinary.sha256).toBe(idV1.sha256)
      expect(afterEvBad.binding.harnessPolicy?.upgradedFrom).toBeUndefined()
    }
    await dEvBad.close()

    // 4c. Upgraded peer drops "plan" mode from availableModes -> refuses, zero upgrade journal, V1 pin preserved.
    unlinkSync(link)
    symlinkSync(v2NoPlanBin, link)
    const noPlanStore = makeMemoryStore()
    const noPlanEvents: Record<string, unknown>[] = []
    noPlanStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedPlanV1))
    const dNoPlan = makeTestDriver({
      profile: antigravityProfile, cwd: dir, storage: noPlanStore, bin: link, parentID,
      scope: planScope, permissionBridge: permBridge, bridgeJournal: (e) => noPlanEvents.push(e),
    }, cleanups)
    const rNoPlan = await collectStreamParts((await dNoPlan.doStream(calls.cont)).stream)
    expect(rNoPlan.errorText).toContain("plan")
    expect(noPlanEvents.some((e) => e["event"] === "harness-policy-upgraded")).toBe(false)
    const afterNoPlan = readSessionBindingDocument(noPlanStore.map.get(`${BINDING_PREFIX}${sid}`))
    if (afterNoPlan.kind === "ok" && afterNoPlan.binding.kind === "owned-trajectory") {
      expect(afterNoPlan.binding.harnessPolicy?.acpBinary.sha256).toBe(idV1.sha256)
      expect(afterNoPlan.binding.harnessPolicy?.upgradedFrom).toBeUndefined()
    }
    await dNoPlan.close()

    // 4d. Upgraded peer advertises "plan" but rejects session/set_mode("plan") -> fails before persistence, zero upgrade journal, V1 pin preserved.
    unlinkSync(link)
    symlinkSync(v2RejectModeBin, link)
    const rejStore = makeMemoryStore()
    const rejEvents: Record<string, unknown>[] = []
    rejStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedPlanV1))
    const dRej = makeTestDriver({
      profile: antigravityProfile, cwd: dir, storage: rejStore, bin: link, parentID,
      scope: planScope, permissionBridge: permBridge, bridgeJournal: (e) => rejEvents.push(e),
    }, cleanups)
    const rRej = await collectStreamParts((await dRej.doStream(calls.cont)).stream)
    expect(rRej.errorText).toContain("policy failed")
    expect(rejEvents.some((e) => e["event"] === "harness-policy-upgraded")).toBe(false)
    const afterRej = readSessionBindingDocument(rejStore.map.get(`${BINDING_PREFIX}${sid}`))
    if (afterRej.kind === "ok" && afterRej.binding.kind === "owned-trajectory") {
      expect(afterRej.binding.harnessPolicy?.acpBinary.sha256).toBe(idV1.sha256)
      expect(afterRej.binding.harnessPolicy?.upgradedFrom).toBeUndefined()
    }
    await dRej.close()

    // 4e. Storage persistence failure on upgraded continuation must NOT emit harness-policy-upgraded journal.
    unlinkSync(link)
    symlinkSync(v2OkBin, link)
    const failMap = new Map<string, unknown>([[`${BINDING_PREFIX}${sid}`, structuredClone(savedPlanV1)]])
    const failingStore: NativeDelegationStore = {
      get: async (key) => failMap.get(key),
      set: async (key, value) => {
        if (key === `${BINDING_PREFIX}${sid}`) throw new Error("disk-full-persist-fail")
        failMap.set(key, value)
      },
      remove: async (key) => { failMap.delete(key) },
    }
    const failEvents: Record<string, unknown>[] = []
    const dFailPersist = makeTestDriver({
      profile: antigravityProfile, cwd: dir, storage: failingStore, bin: link, parentID,
      scope: planScope, permissionBridge: permBridge, bridgeJournal: (e) => failEvents.push(e),
    }, cleanups)
    const rFailPersist = await collectStreamParts((await dFailPersist.doStream(calls.cont)).stream)
    expect(rFailPersist.errorText).toContain("disk-full-persist-fail")
    expect(failEvents.some((e) => e["event"] === "harness-policy-upgraded")).toBe(false)
    await dFailPersist.close()
  })

  test("5. fork path requires policy qualification (incl. plan and explicit evidence), checks live peer capabilities, preserves safe session/new fallback, and avoids false upgrade journals", async () => {
    const dir = makeScratch("fork-qual")
    const cellar = join(dir, ".linuxbrew", "Cellar", "agy")
    const v1Bin = join(cellar, "1.5.24", "bin", "agy")
    const v2OkBin = join(cellar, "1.5.25", "bin", "agy")
    const v2NoForkBin = join(cellar, "1.5.26", "bin", "agy")
    const v2NoPlanBin = join(cellar, "1.5.27", "bin", "agy")
    const link = join(dir, "bin", "agy")
    mkdirSync(dirname(link), { recursive: true })
    const logV1 = join(dir, "f1.ndjson")
    const logV2EvBad = join(dir, "f2-evbad.ndjson")
    const logV2PlanOk = join(dir, "f2-planok.ndjson")
    const logV2NoFork = join(dir, "f2-nofork.ndjson")
    const logV2NoPlan = join(dir, "f2-noplan.ndjson")
    writeForkCapableAcpBin(v1Bin, { agentVersion: "1.5.24", wireLog: logV1 })
    writeForkCapableAcpBin(v2OkBin, { agentVersion: "1.5.25", wireLog: logV2EvBad, salt: "v2-evbad" })
    writeForkCapableAcpBin(v2NoForkBin, { agentVersion: "1.5.26", wireLog: logV2NoFork, fork: false })
    writeForkCapableAcpBin(v2NoPlanBin, { agentVersion: "1.5.27", wireLog: logV2NoPlan, availableModes: ["default"] })
    symlinkSync(v1Bin, link)

    const idV1 = readArtifactIdentity(link)
    const planScope = makePlanScope(dir)
    const permBridge = makeAllowPermissionBridge()
    const parentID = "ses_parent_fq"
    const sid = "ses_src_fq"
    const provider = antigravityProfile.provider

    const srcStore = makeMemoryStore()
    const dSrc = makeTestDriver({ profile: antigravityProfile, cwd: dir, storage: srcStore, bin: link, parentID }, cleanups)
    const rSrc = await collectStreamParts((await dSrc.doStream(makeCellarTurnCalls(provider, sid, parentID, "").turn1)).stream)
    expect(rSrc.errorText).toBe("")
    await dSrc.close()
    const savedSrcV1 = structuredClone(srcStore.map.get(`${BINDING_PREFIX}${sid}`))
    const srcRead = readSessionBindingDocument(savedSrcV1)
    if (srcRead.kind !== "ok" || srcRead.binding.kind !== "owned-trajectory") throw new Error("expected source binding")
    const srcForeignID = srcRead.binding.foreignSessionID
    const calls = makeCellarTurnCalls(provider, sid, parentID, rSrc.text)

    // 5a. Explicit harnessPolicyEvidence pinned to V1 on build fork AND plan fork -> safe fresh session/new fallback (zero session/fork, zero ineligible source ID, zero upgradedFrom, zero upgrade journal).
    unlinkSync(link)
    symlinkSync(v2OkBin, link)
    for (const modeCase of [
      { label: "build-ev-mismatch", forkId: "ses_fork_build_evbad", agent: "build", scope: undefined },
      { label: "plan-ev-mismatch", forkId: "ses_fork_plan_evbad", agent: "plan", scope: planScope },
    ]) {
      const before = readWireMessages(logV2EvBad).length
      const fStore = makeMemoryStore()
      const fEvents: Record<string, unknown>[] = []
      fStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedSrcV1))
      const d = makeTestDriver({
        profile: antigravityProfile, cwd: dir, storage: fStore, bin: link, parentID,
        ...(modeCase.scope === undefined ? {} : { scope: modeCase.scope, permissionBridge: permBridge }),
        harnessPolicyEvidence: { harness: "antigravity", acpBinary: idV1, evidence: "stale-v1-explicit" },
        bridgeJournal: (e) => fEvents.push(e),
      }, cleanups)
      const res = await collectStreamParts((await d.doStream(calls.fork(modeCase.forkId, modeCase.agent))).stream)
      expect(res.errorText, modeCase.label).toBe("")
      const msgs = readWireMessages(logV2EvBad).slice(before)
      const methods = msgs.flatMap((m) => (typeof m["method"] === "string" ? [m["method"]] : []))
      expect(methods, modeCase.label).toContain("session/new")
      expect(methods, modeCase.label).not.toContain("session/fork")
      expect(JSON.stringify(msgs), `${modeCase.label} no ineligible source ID`).not.toContain(srcForeignID)
      expect(fEvents.some((e) => e["event"] === "harness-policy-upgraded"), modeCase.label).toBe(false)
      const forked = readSessionBindingDocument(fStore.map.get(`${BINDING_PREFIX}${modeCase.forkId}`))
      expect(forked.kind).toBe("ok")
      if (forked.kind === "ok" && forked.binding.kind === "owned-trajectory") {
        expect(forked.binding.foreignSessionID, modeCase.label).not.toBe(srcForeignID)
        expect(forked.binding.harnessPolicy?.upgradedFrom).toBeUndefined()
      }
      await d.close()
    }

    // 5b. Qualifying plan fork with fresh explicit V2 evidence executes session/fork, asserts plan mode, persists upgradedFrom, and journals once.
    writeForkCapableAcpBin(v2OkBin, { agentVersion: "1.5.25", wireLog: logV2PlanOk, salt: "v2-planok" })
    const idV2Fresh = readArtifactIdentity(link)
    const planForkStore = makeMemoryStore()
    const planForkEvents: Record<string, unknown>[] = []
    planForkStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedSrcV1))
    const dPlanFork = makeTestDriver({
      profile: antigravityProfile, cwd: dir, storage: planForkStore, bin: link, parentID,
      scope: planScope, permissionBridge: permBridge,
      harnessPolicyEvidence: { harness: "antigravity", acpBinary: idV2Fresh, evidence: "fresh-v2-explicit" },
      bridgeJournal: (e) => planForkEvents.push(e),
    }, cleanups)
    const rPlanFork = await collectStreamParts((await dPlanFork.doStream(calls.fork("ses_fork_plan_ok", "plan"))).stream)
    expect(rPlanFork.errorText).toBe("")
    expect(readWireMethods(logV2PlanOk)).toContain("session/fork")
    expect(readWireMethods(logV2PlanOk)).not.toContain("session/new")
    expect(setModeIdsFromWire(logV2PlanOk)).toContain("plan")
    expect(planForkEvents.filter((e) => e["event"] === "harness-policy-upgraded")).toHaveLength(1)
    const planForkBinding = readSessionBindingDocument(planForkStore.map.get(`${BINDING_PREFIX}ses_fork_plan_ok`))
    expect(planForkBinding.kind).toBe("ok")
    if (planForkBinding.kind === "ok" && planForkBinding.binding.kind === "owned-trajectory") {
      expect(planForkBinding.binding.harnessPolicy?.acpBinary.sha256).toBe(idV2Fresh.sha256)
      expect(planForkBinding.binding.harnessPolicy?.upgradedFrom?.sha256).toBe(idV1.sha256)
    }
    await dPlanFork.close()

    // 5c. Upgraded peer drops sessionCapabilities.fork -> safe fresh session/new fallback without session/fork or upgrade journal.
    unlinkSync(link)
    symlinkSync(v2NoForkBin, link)
    const noForkStore = makeMemoryStore()
    const noForkEvents: Record<string, unknown>[] = []
    noForkStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedSrcV1))
    const dNoFork = makeTestDriver({
      profile: antigravityProfile, cwd: dir, storage: noForkStore, bin: link, parentID,
      bridgeJournal: (e) => noForkEvents.push(e),
    }, cleanups)
    const rNoFork = await collectStreamParts((await dNoFork.doStream(calls.fork("ses_fork_nofork"))).stream)
    expect(rNoFork.errorText).toBe("")
    expect(readWireMethods(logV2NoFork)).toContain("session/new")
    expect(readWireMethods(logV2NoFork)).not.toContain("session/fork")
    expect(noForkEvents.some((e) => e["event"] === "harness-policy-upgraded")).toBe(false)
    await dNoFork.close()

    // 5d. Upgraded peer advertises fork but drops "plan" mode in session/fork response -> refuses fail-closed before persistence, zero upgrade journal.
    unlinkSync(link)
    symlinkSync(v2NoPlanBin, link)
    const forkNoPlanStore = makeMemoryStore()
    const forkNoPlanEvents: Record<string, unknown>[] = []
    forkNoPlanStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedSrcV1))
    const dForkNoPlan = makeTestDriver({
      profile: antigravityProfile, cwd: dir, storage: forkNoPlanStore, bin: link, parentID,
      scope: planScope, permissionBridge: permBridge,
      bridgeJournal: (e) => forkNoPlanEvents.push(e),
    }, cleanups)
    const rForkNoPlan = await collectStreamParts((await dForkNoPlan.doStream(calls.fork("ses_fork_noplan", "plan"))).stream)
    expect(rForkNoPlan.errorText).toContain("plan")
    expect(forkNoPlanStore.map.get(`${BINDING_PREFIX}ses_fork_noplan`)).toBeUndefined()
    expect(forkNoPlanEvents.some((e) => e["event"] === "harness-policy-upgraded")).toBe(false)
    await dForkNoPlan.close()

    // 5e. Restricted non-plan (asking) fork and missing-agentInfo.version fork on upgraded V2 binary:
    // both fall back cleanly to independent session/new without passing ineligible sourceForeignID or upgradedFrom.
    const v2OmitVerBin = join(cellar, "1.5.28", "bin", "agy")
    const logV2OmitVer = join(dir, "f2-omitver.ndjson")
    const logV2Asking = join(dir, "f2-asking.ndjson")
    writeForkCapableAcpBin(v2OmitVerBin, { agentVersion: undefined, wireLog: logV2OmitVer, salt: "v2-omitver" })
    unlinkSync(link)
    symlinkSync(v2OmitVerBin, link)
    const omitStore = makeMemoryStore()
    const omitEvents: Record<string, unknown>[] = []
    omitStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedSrcV1))
    const dOmitFork = makeTestDriver({
      profile: antigravityProfile, cwd: dir, storage: omitStore, bin: link, parentID,
      bridgeJournal: (e) => omitEvents.push(e),
    }, cleanups)
    const rOmitFork = await collectStreamParts((await dOmitFork.doStream(calls.fork("ses_fork_omitver"))).stream)
    expect(rOmitFork.errorText).toBe("")
    expect(readWireMethods(logV2OmitVer)).toContain("session/new")
    expect(readWireMethods(logV2OmitVer)).not.toContain("session/fork")
    expect(JSON.stringify(readWireMessages(logV2OmitVer))).not.toContain(srcForeignID)
    expect(omitEvents.some((e) => e["event"] === "harness-policy-upgraded")).toBe(false)
    await dOmitFork.close()

    writeForkCapableAcpBin(v2OkBin, { agentVersion: "1.5.25", wireLog: logV2Asking, salt: "v2-asking" })
    unlinkSync(link)
    symlinkSync(v2OkBin, link)
    const askStore = makeMemoryStore()
    const askEvents: Record<string, unknown>[] = []
    askStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedSrcV1))
    const dAskFork = makeTestDriver({
      profile: antigravityProfile, cwd: dir, storage: askStore, bin: link, parentID,
      scope: { kind: "resolved", agent: "careful", rules: [{ action: "edit", resource: "*", effect: "ask", provenance: "role-or-operator" }], complete: true },
      permissionBridge: permBridge,
      bridgeJournal: (e) => askEvents.push(e),
    }, cleanups)
    const rAskFork = await collectStreamParts((await dAskFork.doStream(calls.fork("ses_fork_asking", "careful"))).stream)
    expect(rAskFork.errorText).toBe("")
    expect(readWireMethods(logV2Asking)).toContain("session/new")
    expect(readWireMethods(logV2Asking)).not.toContain("session/fork")
    expect(JSON.stringify(readWireMessages(logV2Asking))).not.toContain(srcForeignID)
    expect(askEvents.some((e) => e["event"] === "harness-policy-upgraded")).toBe(false)
    await dAskFork.close()

    // 5f. Plan fork where session/set_mode("plan") rejects OR sent persistence fails -> zero harness-policy-upgraded journal and zero upgradedFrom persisted.
    const v2RejectForkBin = join(cellar, "1.5.29", "bin", "agy")
    writeForkCapableAcpBin(v2RejectForkBin, { agentVersion: "1.5.29", wireLog: join(dir, "f2-rejmode.ndjson"), rejectSetMode: true })
    unlinkSync(link)
    symlinkSync(v2RejectForkBin, link)
    const rejForkStore = makeMemoryStore()
    const rejForkEvents: Record<string, unknown>[] = []
    rejForkStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedSrcV1))
    const dRejFork = makeTestDriver({
      profile: antigravityProfile, cwd: dir, storage: rejForkStore, bin: link, parentID,
      scope: planScope, permissionBridge: permBridge,
      bridgeJournal: (e) => rejForkEvents.push(e),
    }, cleanups)
    const rRejFork = await collectStreamParts((await dRejFork.doStream(calls.fork("ses_fork_rejmode", "plan"))).stream)
    expect(rRejFork.errorText).toContain("policy failed")
    expect(rejForkEvents.some((e) => e["event"] === "harness-policy-upgraded")).toBe(false)
    const rejForkStored = readSessionBindingDocument(rejForkStore.map.get(`${BINDING_PREFIX}ses_fork_rejmode`))
    if (rejForkStored.kind === "ok" && rejForkStored.binding.kind === "owned-trajectory") {
      expect(rejForkStored.binding.harnessPolicy?.upgradedFrom).toBeUndefined()
    }
    await dRejFork.close()

    unlinkSync(link)
    symlinkSync(v2OkBin, link)
    const failForkMap = new Map<string, unknown>([[`${BINDING_PREFIX}${sid}`, structuredClone(savedSrcV1)]])
    const failForkStore: NativeDelegationStore = {
      get: async (key) => failForkMap.get(key),
      set: async (key, value) => {
        if (key === `${BINDING_PREFIX}ses_fork_failpersist` && isRecord(value) && Reflect.get(value, "phase") === "sent") {
          throw new Error("fork-sent-persist-fail")
        }
        failForkMap.set(key, value)
      },
      remove: async (key) => { failForkMap.delete(key) },
    }
    const failForkEvents: Record<string, unknown>[] = []
    const dFailFork = makeTestDriver({
      profile: antigravityProfile, cwd: dir, storage: failForkStore, bin: link, parentID,
      scope: planScope, permissionBridge: permBridge,
      bridgeJournal: (e) => failForkEvents.push(e),
    }, cleanups)
    const rFailFork = await collectStreamParts((await dFailFork.doStream(calls.fork("ses_fork_failpersist", "plan"))).stream)
    expect(rFailFork.errorText).toContain("fork-sent-persist-fail")
    expect(failForkEvents.some((e) => e["event"] === "harness-policy-upgraded")).toBe(false)
    await dFailFork.close()
  })

  test("6. narrow explicit read:/secret/*:deny dropped by global-read floor on upgraded plan fork falls back to fresh session/new without session/fork, source ID, upgradedFrom, or upgrade journal while preserving qualifying plan and build forks", async () => {
    const dir = makeScratch("plan-narrow-read")
    const cellar = join(dir, ".linuxbrew", "Cellar", "agy")
    const v1Bin = join(cellar, "1.5.24", "bin", "agy")
    const v2Bin = join(cellar, "1.5.25", "bin", "agy")
    const link = join(dir, "bin", "agy")
    mkdirSync(dirname(link), { recursive: true })
    const logV1 = join(dir, "nr-v1.ndjson")
    const logV2Narrow = join(dir, "nr-v2-narrow.ndjson")
    const logV2QualPlan = join(dir, "nr-v2-qual-plan.ndjson")
    const logV2QualBuild = join(dir, "nr-v2-qual-build.ndjson")
    writeForkCapableAcpBin(v1Bin, { agentVersion: "1.5.24", wireLog: logV1 })
    writeForkCapableAcpBin(v2Bin, { agentVersion: "1.5.25", wireLog: logV2Narrow, salt: "nr-v2-narrow" })
    symlinkSync(v1Bin, link)

    const idV1 = readArtifactIdentity(link)
    const permBridge = makeAllowPermissionBridge()
    const basePlanScope = makePlanScope(dir)
    if (basePlanScope.kind !== "resolved") throw new Error("expected resolved plan scope")
    const narrowReadPlanScope = {
      ...basePlanScope,
      rules: [
        ...basePlanScope.rules,
        { action: "read", resource: "/secret/*", effect: "deny" as const, provenance: "role-or-operator" as const },
      ],
    }

    const parentID = "ses_parent_nr"
    const sid = "ses_src_nr"
    const provider = antigravityProfile.provider
    const srcStore = makeMemoryStore()
    const dSrc = makeTestDriver({ profile: antigravityProfile, cwd: dir, storage: srcStore, bin: link, parentID }, cleanups)
    const rSrc = await collectStreamParts((await dSrc.doStream(makeCellarTurnCalls(provider, sid, parentID, "").turn1)).stream)
    expect(rSrc.errorText).toBe("")
    await dSrc.close()

    const savedSrcV1 = structuredClone(srcStore.map.get(`${BINDING_PREFIX}${sid}`))
    const srcRead = readSessionBindingDocument(savedSrcV1)
    if (srcRead.kind !== "ok" || srcRead.binding.kind !== "owned-trajectory") throw new Error("expected source binding")
    const srcForeignID = srcRead.binding.foreignSessionID
    const calls = makeCellarTurnCalls(provider, sid, parentID, rSrc.text)

    // 6a. Upgraded plan fork carrying narrow explicit read:/secret/*:deny dropped by global-read floor:
    // must NOT send session/fork or source foreign session ID, persist upgradedFrom, or journal harness-policy-upgraded.
    unlinkSync(link)
    symlinkSync(v2Bin, link)
    const narrowStore = makeMemoryStore()
    const narrowEvents: Record<string, unknown>[] = []
    narrowStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedSrcV1))
    const dNarrow = makeTestDriver({
      profile: antigravityProfile, cwd: dir, storage: narrowStore, bin: link, parentID,
      scope: narrowReadPlanScope, permissionBridge: permBridge,
      bridgeJournal: (e) => narrowEvents.push(e),
    }, cleanups)
    const rNarrow = await collectStreamParts((await dNarrow.doStream(calls.fork("ses_fork_plan_narrow_read", "plan"))).stream)
    expect(rNarrow.errorText).toBe("")
    expect(readWireMethods(logV2Narrow)).toContain("session/new")
    expect(readWireMethods(logV2Narrow)).not.toContain("session/fork")
    expect(JSON.stringify(readWireMessages(logV2Narrow))).not.toContain(srcForeignID)
    expect(setModeIdsFromWire(logV2Narrow)).toContain("plan")
    expect(narrowEvents.some((e) => e["event"] === "harness-policy-upgraded")).toBe(false)
    const narrowBinding = readSessionBindingDocument(narrowStore.map.get(`${BINDING_PREFIX}ses_fork_plan_narrow_read`))
    expect(narrowBinding.kind).toBe("ok")
    if (narrowBinding.kind === "ok" && narrowBinding.binding.kind === "owned-trajectory") {
      expect(narrowBinding.binding.foreignSessionID).not.toBe(srcForeignID)
      expect(narrowBinding.binding.harnessPolicy?.upgradedFrom).toBeUndefined()
      expect(narrowBinding.binding.harnessPolicy).toBeUndefined()
    }
    await dNarrow.close()

    // 6b. Qualifying plan fork without the dropped narrow read deny still uses session/fork, persists upgradedFrom, and journals once.
    writeForkCapableAcpBin(v2Bin, { agentVersion: "1.5.25", wireLog: logV2QualPlan, salt: "nr-v2-qual-plan" })
    const idV2Plan = readArtifactIdentity(link)
    const qualPlanStore = makeMemoryStore()
    const qualPlanEvents: Record<string, unknown>[] = []
    qualPlanStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedSrcV1))
    const dQualPlan = makeTestDriver({
      profile: antigravityProfile, cwd: dir, storage: qualPlanStore, bin: link, parentID,
      scope: basePlanScope, permissionBridge: permBridge,
      bridgeJournal: (e) => qualPlanEvents.push(e),
    }, cleanups)
    const rQualPlan = await collectStreamParts((await dQualPlan.doStream(calls.fork("ses_fork_plan_qual", "plan"))).stream)
    expect(rQualPlan.errorText).toBe("")
    expect(readWireMethods(logV2QualPlan)).toContain("session/fork")
    expect(readWireMethods(logV2QualPlan)).not.toContain("session/new")
    expect(setModeIdsFromWire(logV2QualPlan)).toContain("plan")
    expect(qualPlanEvents.filter((e) => e["event"] === "harness-policy-upgraded")).toHaveLength(1)
    const qualPlanBinding = readSessionBindingDocument(qualPlanStore.map.get(`${BINDING_PREFIX}ses_fork_plan_qual`))
    expect(qualPlanBinding.kind).toBe("ok")
    if (qualPlanBinding.kind === "ok" && qualPlanBinding.binding.kind === "owned-trajectory") {
      expect(qualPlanBinding.binding.harnessPolicy?.acpBinary.sha256).toBe(idV2Plan.sha256)
      expect(qualPlanBinding.binding.harnessPolicy?.upgradedFrom?.sha256).toBe(idV1.sha256)
    }
    await dQualPlan.close()

    // 6c. Non-plan unrestricted build fork remains unaffected: sends session/fork, persists upgradedFrom, and journals once.
    writeForkCapableAcpBin(v2Bin, { agentVersion: "1.5.25", wireLog: logV2QualBuild, salt: "nr-v2-qual-build" })
    const idV2Build = readArtifactIdentity(link)
    const qualBuildStore = makeMemoryStore()
    const qualBuildEvents: Record<string, unknown>[] = []
    qualBuildStore.map.set(`${BINDING_PREFIX}${sid}`, structuredClone(savedSrcV1))
    const dQualBuild = makeTestDriver({
      profile: antigravityProfile, cwd: dir, storage: qualBuildStore, bin: link, parentID,
      bridgeJournal: (e) => qualBuildEvents.push(e),
    }, cleanups)
    const rQualBuild = await collectStreamParts((await dQualBuild.doStream(calls.fork("ses_fork_build_qual", "build"))).stream)
    expect(rQualBuild.errorText).toBe("")
    expect(readWireMethods(logV2QualBuild)).toContain("session/fork")
    expect(readWireMethods(logV2QualBuild)).not.toContain("session/new")
    expect(qualBuildEvents.filter((e) => e["event"] === "harness-policy-upgraded")).toHaveLength(1)
    const qualBuildBinding = readSessionBindingDocument(qualBuildStore.map.get(`${BINDING_PREFIX}ses_fork_build_qual`))
    expect(qualBuildBinding.kind).toBe("ok")
    if (qualBuildBinding.kind === "ok" && qualBuildBinding.binding.kind === "owned-trajectory") {
      expect(qualBuildBinding.binding.harnessPolicy?.acpBinary.sha256).toBe(idV2Build.sha256)
      expect(qualBuildBinding.binding.harnessPolicy?.upgradedFrom?.sha256).toBe(idV1.sha256)
    }
    await dQualBuild.close()
  })
})
