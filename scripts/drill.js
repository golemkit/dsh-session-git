#!/usr/bin/env node
/**
 * DSH 升级 drill：对「已安装的 DSH」跑只读的行为级契约断言。
 *
 * 目的：DSH 升级当天五秒内知道哪条契约变了。断言的是插件依赖的宿主行为，不是符号是否存在：
 * 符号级断言在语义变更后仍然绿（探针 B4 已确认），所以这里每条都要求能真的调一次、构造一次。
 *
 * 用法与档位、退出码、门判据、假绿闸门、未覆盖项：见 --help（下方 USAGE）。
 *
 * 解析策略：插件仓里 require DSH 会 MODULE_NOT_FOUND（探针 B1 实测 4/4 失败），
 * 所以先找 dsh 可执行文件 → realpath → createRequire(<install>/package.json)，再动态 import。
 * 零第三方依赖：只 import node: 内置模块；DSH 包在运行时从安装根解析，不进本包 dependencies。
 */
import { spawnSync } from 'node:child_process'
import { accessSync, closeSync, constants as fsConstants, existsSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const MANIFEST = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const PLUGIN = MANIFEST.name
const FAST_BUDGET_MS = 1000
const FULL_BUDGET_MS = 3000

const USAGE = `drill — DSH 升级 drill（${PLUGIN}@${MANIFEST.version}）

用法：
  node scripts/drill.js [--fast|--full] [--json]
  node scripts/drill.js --corpus [--json]
  node scripts/drill.js --help

档位：
  --fast    默认。门（stderr 一行 + layer 头）+ 版本 + 缓存/注册/fork 标记/快照契约。
            实测约 0.2–0.5 s；预算 1 s（超出只告警，不判 FAIL）。
  --full    fast + \`--dump-config-schema\` 诊断面（x-cordis.diagnostics 里不得出现
            "Selected profile bundle \\"<name>\\" could not be loaded"）。实测约 1.6–2 s；预算 3 s。
  --json    机器可读输出（逐条 verdict、耗时、退出码；--corpus 时输出语料 JSON）。
  --corpus  只报不断言：语料 counts（seeded / seeded&&cut>0 / 已识别 + 分解），走投影缓存，
            每次现算、不硬编码 N。有数据 exit 0，无数据 exit 2；没有 PASS/FAIL 判定。

门的唯一判据（不要看退出码）：
  stderr 不得有 \`dsh: skipping profile bundle "<name>": …\`，且组装树里要有 \`# == <name>\` layer 头。
  \`dsh <profile> --dump-config\` 在挡与不挡时都 exit 0；\`--dump-config-schema\` 的退出码在健康
  基线上本来就是 1（5 条与本插件无关的 "unrecognized Loader tree carrier" error），也不能用。

前置条件与假绿闸门：
  - 门断言需要真实、可写的 profile（DSH 每次 dump 都会重写 <profile>/cordis.yml，内容幂等）。
    空 DSH_HOME 会被 DSH 自动初始化成 template profile——插件根本没被选中，所以「没有 skip 行」
    不代表门在响。drill 先断言「插件被选中」，不满足一律 SKIP + 原因，**不记 PASS**。
  - 无 DSH（PATH 上没有 dsh 且未设 DSH_BIN）时，相关断言一律 SKIP。
  - 退出码：0 = 全 PASS；1 = 有 FAIL；2 = 有 SKIP / 没有可跑断言（不算通过）。MANUAL 不计入。

环境变量：
  DSH_HOME          默认 ~/.dsh
  DSH_PROFILE       默认 web
  DSH_BIN           指定 dsh 可执行文件（默认从 PATH 找）
  DSH_INSTALL_ROOT  覆盖 DSH 安装根（仅用于反向控制：指向篡改过的假包，验证 drill 会红）

未覆盖（每次运行都打印一行 MANUAL，绝不会自动 PASS）：
  第 7 条「启动后无新的 deprecation warn」需要完整 \`dsh web\` boot + 30 s 观测窗 + 基线语料，
  fast 档做不了，也不该假装做。2026-12-07 已核实：registry 级 stateOf 只在用户执行 merge 时
  被调用（lib/commands.js:145、lib/tools.js:89），空转 30 s 本来就不会触发它；
  ~/.dsh/logs/startup-*.log 只在启动失败时写诊断。所以这是人工/soak 项，不进 --fast。
`

class Skip extends Error {}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const round1 = (ms) => Math.round(ms * 10) / 10
const bareId = (id) => String(id).replace(/^session-/u, '').toLowerCase()
const preview = (value, limit = 160) => {
  let text
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (text === undefined) text = String(value)
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function findExecutable(name) {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (dir === '') continue
    const candidate = join(dir, name)
    try {
      accessSync(candidate, fsConstants.X_OK)
      return candidate
    } catch {
      // 继续找下一个目录
    }
  }
  return undefined
}

function resolveDshHome() {
  const configured = process.env.DSH_HOME?.trim()
  return configured === undefined || configured === '' ? join(homedir(), '.dsh') : configured
}

function profileName() {
  const configured = process.env.DSH_PROFILE?.trim()
  return configured === undefined || configured === '' ? 'web' : configured
}

/**
 * 找到「已安装的 DSH」。不信任进程内版本号（插件解析不回宿主包），只为拿到安装根与可执行文件。
 * 返回 { ok:false, reason } 或 { ok:true, spawnBin?, binary?, installDir, manifest, req }。
 */
function resolveInstalledDsh() {
  let spawnBin
  let binary
  const configuredBin = process.env.DSH_BIN?.trim()
  if (configuredBin !== undefined && configuredBin !== '') {
    try {
      accessSync(configuredBin, fsConstants.R_OK | fsConstants.X_OK)
      binary = realpathSync(configuredBin) // nvm 的 bin/dsh 是符号链接，必须解到 <install>/lib/bin.js
      spawnBin = configuredBin
    } catch {
      return { ok: false, reason: `DSH_BIN=${configuredBin} is not an executable file` }
    }
  } else {
    const found = findExecutable('dsh')
    if (found !== undefined) {
      try {
        binary = realpathSync(found)
      } catch {
        return { ok: false, reason: `cannot resolve the "dsh" executable at ${found}` }
      }
      spawnBin = found
    }
  }

  const configuredRoot = process.env.DSH_INSTALL_ROOT?.trim()
  let installDir
  if (configuredRoot !== undefined && configuredRoot !== '') {
    try {
      installDir = configuredRoot
      accessSync(join(installDir, 'package.json'), fsConstants.R_OK)
    } catch {
      return { ok: false, reason: `DSH_INSTALL_ROOT=${configuredRoot} has no readable package.json` }
    }
  } else if (binary !== undefined) {
    try {
      installDir = dirname(dirname(binary)) // <install>/lib/bin.js → <install>
      accessSync(join(installDir, 'package.json'), fsConstants.R_OK)
    } catch {
      return { ok: false, reason: `cannot derive the DSH install root from ${binary}` }
    }
  } else {
    return { ok: false, reason: 'dsh is not on PATH and DSH_INSTALL_ROOT is not set (set DSH_BIN to the dsh executable)' }
  }

  let manifest
  try {
    manifest = JSON.parse(readFileSync(join(installDir, 'package.json'), 'utf8'))
  } catch (error) {
    return { ok: false, reason: `cannot read ${join(installDir, 'package.json')}: ${String(error?.message ?? error)}` }
  }
  if (manifest.name !== '@deepseek-ai/dsh') return { ok: false, reason: `unexpected install manifest: ${join(installDir, 'package.json')} is ${JSON.stringify(manifest.name)}` }
  return { ok: true, spawnBin, binary, installDir, manifest, req: createRequire(join(installDir, 'package.json')) }
}

const loadFromInstall = async (dsh, spec) => import(pathToFileURL(dsh.req.resolve(spec)).href)

function spawnCaptured(dsh, args, timeout = 120000) {
  if (dsh.spawnBin === undefined) throw new Skip('dsh executable not found; set DSH_BIN — cannot spawn `dsh`')
  const result = spawnSync(dsh.spawnBin, args, { encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, cwd: ROOT })
  if (result.error !== undefined && result.error !== null) throw new Error(`failed to spawn "${dsh.spawnBin} ${args.join(' ')}": ${String(result.error.message ?? result.error)}`)
  return { status: result.status, signal: result.signal, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

/** 断言行收集器：PASS/FAIL/SKIP 都带耗时；SKIP 用 Skip 抛出。 */
async function collect(assertions, id, fn) {
  const started = performance.now()
  try {
    const detail = await fn()
    assertions.push({ id, verdict: 'PASS', ms: round1(performance.now() - started), detail })
  } catch (error) {
    const ms = round1(performance.now() - started)
    if (error instanceof Skip) {
      assertions.push({ id, verdict: 'SKIP', ms, detail: error.message })
      return
    }
    assertions.push({ id, verdict: 'FAIL', ms, detail: `${error?.constructor?.name ?? 'Error'}: ${error?.message ?? error}` })
  }
}

// ---------------------------------------------------------------------------
// 契约 1：门没响（stderr 一行 + 组装树 layer 头）与契约 1b：诊断面（--full）
// ---------------------------------------------------------------------------

/**
 * 门断言的前置闸门：空 DSH_HOME 会被 DSH 自动建 template profile，插件没被选中时
 * 「没有 skip 行」是假绿。所以先要求「真实 profile + 插件在 bundle 选择里 + profile 可写」，
 * 不满足一律 SKIP（带原因），绝不 PASS。
 */
function requireSelectedProfile(dsh) {
  const home = resolveDshHome()
  const profile = profileName()
  const profileDir = join(home, 'profiles', profile)
  const profileManifestPath = join(profileDir, 'package.json')
  if (!existsSync(profileManifestPath)) {
    throw new Skip(`no profile manifest at ${profileManifestPath}; DSH would auto-create a template profile that does not select "${PLUGIN}", so "no skipping line" would be a false green. Set DSH_HOME to the real home (or a copy).`)
  }
  let profileManifest
  try {
    profileManifest = JSON.parse(readFileSync(profileManifestPath, 'utf8'))
  } catch (error) {
    throw new Skip(`cannot parse ${profileManifestPath}: ${String(error?.message ?? error)}`)
  }
  const bundles = Array.isArray(profileManifest?.dsh?.profile?.bundles) ? profileManifest.dsh.profile.bundles : []
  const dependencies = profileManifest?.dependencies ?? {}
  if (!bundles.includes(PLUGIN) && dependencies[PLUGIN] === undefined) {
    throw new Skip(`"${PLUGIN}" is not selected in profile "${profile}" (${profileManifestPath}); the gate verdict would be vacuously green`)
  }
  try {
    accessSync(profileDir, fsConstants.W_OK)
  } catch {
    throw new Skip(`profile dir ${profileDir} is not writable; "dsh ${profile} --dump-config" rewrites ${profile}/cordis.yml (DSH behavior, idempotent content), so the gate face cannot be read here`)
  }
  return { home, profile, profileDir, profileManifestPath }
}

async function contractGate(dsh) {
  const { home, profile } = requireSelectedProfile(dsh)
  const result = spawnCaptured(dsh, [profile, '--dump-config'])
  const skipLines = result.stderr
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => /^dsh: skipping profile bundle "[^"]+": /u.test(line))
  const ourPrefix = `dsh: skipping profile bundle ${JSON.stringify(PLUGIN)}: `
  const ours = skipLines.filter((line) => line.startsWith(ourPrefix))
  if (ours.length > 0) {
    throw new Error(`the gate is closed: ${ours[0]}`)
  }
  if (result.stdout.trim() === '') {
    const firstStderrLine = result.stderr.trim().split('\n')[0] ?? '(empty)'
    throw new Error(`"dsh ${profile} --dump-config" produced no assembled tree (exit=${String(result.status)}, signal=${String(result.signal)}); stderr: ${preview(firstStderrLine)}`)
  }
  const layerLine = result.stdout.split('\n').find((line) => line.trimEnd() === `# == ${PLUGIN}`)
  if (layerLine === undefined) {
    throw new Error(`"${PLUGIN}" is selected in profile "${profile}" but the assembled tree has no layer header "# == ${PLUGIN}" (other skipped bundles: ${skipLines.length})`)
  }
  return {
    profile,
    dshHome: home,
    layerHeader: layerLine,
    skippedBundles: skipLines.length,
    stderrBytes: result.stderr.length,
    stdoutBytes: result.stdout.length,
    note: `the gate is judged by the stderr line + this layer header, not by the exit code (exit=${String(result.status)}); DSH rewrote ${join(home, 'profiles', profile, 'cordis.yml')} (idempotent content)`,
  }
}

async function contractDiagnostics(dsh) {
  const { profile } = requireSelectedProfile(dsh)
  const result = spawnCaptured(dsh, [profile, '--dump-config-schema'])
  let doc
  try {
    doc = JSON.parse(result.stdout)
  } catch (error) {
    throw new Error(`"dsh ${profile} --dump-config-schema" stdout is not JSON (exit=${String(result.status)}): ${String(error?.message ?? error)}`)
  }
  const diagnostics = doc?.['x-cordis']?.diagnostics
  if (!Array.isArray(diagnostics)) throw new Error('x-cordis.diagnostics is missing from --dump-config-schema')
  // 不能断言「没有 error」：健康基线上就有 5 条与本插件无关的 unrecognized Loader tree carrier。
  const selected = diagnostics.filter(
    (diagnostic) =>
      diagnostic?.level === 'error' &&
      typeof diagnostic.message === 'string' &&
      diagnostic.message.includes(`Selected profile bundle ${JSON.stringify(PLUGIN)}`) &&
      diagnostic.message.includes('could not be loaded'),
  )
  if (selected.length > 0) throw new Error(`the gate is closed (diagnostic face): ${preview(selected[0].message, 240)}`)
  const errors = diagnostics.filter((diagnostic) => diagnostic?.level === 'error')
  const warnings = diagnostics.filter((diagnostic) => diagnostic?.level === 'warning')
  return {
    profile,
    errors: errors.length,
    warnings: warnings.length,
    complete: doc?.['x-cordis']?.complete,
    selectedBundleErrors: 0,
    note: 'exit code is ignored: the healthy baseline is already 1 because of 5 unrelated level:error diagnostics',
  }
}

// ---------------------------------------------------------------------------
// 契约 2：版本断言在进程外（dsh --version 对安装 manifest + DSH 真实门函数）
// ---------------------------------------------------------------------------

async function contractVersion(dsh) {
  const result = spawnCaptured(dsh, ['--version'])
  if (result.status !== 0) {
    throw new Error(`"dsh --version" exit ${String(result.status)}; stderr: ${preview(result.stderr.trim().split('\n')[0] ?? '(empty)')}`)
  }
  const version = result.stdout.trim()
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)) {
    throw new Error(`unparseable "dsh --version" output: ${JSON.stringify(version)}`)
  }
  if (version !== dsh.manifest.version) {
    throw new Error(`"dsh --version" reports ${version} but the install manifest ${join(dsh.installDir, 'package.json')} says ${String(dsh.manifest.version)}`)
  }
  const appBoot = await loadFromInstall(dsh, '@deepseek-ai/dsh-app-boot')
  if (typeof appBoot.evaluatePluginCompatibility !== 'function') {
    throw new Error('dsh-app-boot no longer exports evaluatePluginCompatibility; the real gate function moved')
  }
  let inProcessVersion
  try {
    inProcessVersion = appBoot.getDshRuntimeVersion?.()
  } catch {
    inProcessVersion = undefined
  }
  // 用 DSH 自己的门函数求值本插件的 package.json（includePrerelease:true 语义由它负责）。
  const issue = appBoot.evaluatePluginCompatibility(MANIFEST, {}, version)
  if (issue !== undefined) {
    throw new Error(`the real DSH gate rejects ${PLUGIN}@${MANIFEST.version} on dsh ${version}: requirements ${preview(JSON.stringify(issue.requirements), 200)}. Only move the engines.dsh upper bound after this drill passes on the new runtime.`)
  }
  return {
    version,
    installVersion: dsh.manifest.version,
    inProcessVersion,
    enginesDsh: MANIFEST.engines?.dsh,
    gateVerdict: 'ACCEPT',
    note: 'the version is read out-of-process (dsh --version); in-process getDshRuntimeVersion() is reported only as a witness',
  }
}

// ---------------------------------------------------------------------------
// 契约 3：sessionProjectionCache 的 cachedSnapshot / coldSnapshot 行为级可用
// ---------------------------------------------------------------------------

async function contractCache(dsh) {
  const [projection, cordis, cacheModule] = await Promise.all([
    loadFromInstall(dsh, '@deepseek-ai/dsh-session-projection'),
    loadFromInstall(dsh, '@deepseek-ai/cordis'),
    loadFromInstall(dsh, '@deepseek-ai/dsh-session-projection-cache'),
  ])
  const Cache = cacheModule.SessionProjectionCache ?? cacheModule.default
  if (typeof Cache !== 'function') throw new Error('dsh-session-projection-cache no longer exports a cache class')
  // 符号存在只是前提（纯符号断言会假绿），下面必须真的调用。
  const missing = ['cachedSnapshot', 'coldSnapshot'].filter((method) => typeof Cache.prototype?.[method] !== 'function')
  if (missing.length > 0) throw new Error(`session projection cache lost method(s): ${missing.join(', ')}`)
  const { Context } = cordis
  if (typeof Context !== 'function') throw new Error('@deepseek-ai/cordis no longer exports Context')
  const ctx = new Context()
  const fiber = ctx.plugin(projection.SessionProjectionRegistry)
  await fiber.await()
  const cache = new Cache(ctx, { writeEveryEvents: 4, writeIntervalMs: 1000 })
  cache.table = { get: () => undefined, put: async () => {} } // 只读假 table，不初始化 storage domain
  const meta = { version: 4, id: `drill-cache-${process.pid}-${Date.now().toString(36)}`, createdAt: Date.now(), isSeeded: false }
  const cold = cache.coldSnapshot(meta, 0, [])
  if (cold === null || typeof cold !== 'object' || typeof cold.asOfSeq !== 'number' || cold.values === null || typeof cold.values !== 'object') {
    throw new Error(`coldSnapshot(meta, 0, []) returned ${preview(cold)}; expected { asOfSeq: number, values: object }`)
  }
  const cached = cache.cachedSnapshot(meta)
  if (cached !== undefined) {
    throw new Error(`cachedSnapshot(meta) on an empty table returned ${preview(cached)}; expected undefined`)
  }
  return {
    coldSnapshot: { asOfSeq: cold.asOfSeq, valueKeys: Object.keys(cold.values).length },
    cachedSnapshot: 'undefined',
    arity: { cachedSnapshot: Cache.prototype.cachedSnapshot.length, coldSnapshot: Cache.prototype.coldSnapshot.length },
  }
}

// ---------------------------------------------------------------------------
// 契约 4：register() 同步返回可调用 thenable；await 后 handle 三方法皆函数
// ---------------------------------------------------------------------------

async function makeRegistry(dsh) {
  const [projection, cordis, zodModule] = await Promise.all([
    loadFromInstall(dsh, '@deepseek-ai/dsh-session-projection'),
    loadFromInstall(dsh, '@deepseek-ai/cordis'),
    loadFromInstall(dsh, 'zod'),
  ])
  if (typeof projection.SessionProjectionRegistry !== 'function') throw new Error('@deepseek-ai/dsh-session-projection no longer exports SessionProjectionRegistry')
  const { Context } = cordis
  if (typeof Context !== 'function') throw new Error('@deepseek-ai/cordis no longer exports Context')
  const z = zodModule.z ?? zodModule.default?.z
  if (typeof z?.number !== 'function') throw new Error('cannot obtain zod from the DSH install (used only to build projection schemas)')
  const ctx = new Context()
  const fiber = ctx.plugin(projection.SessionProjectionRegistry)
  await fiber.await()
  const registry = ctx.sessionProjections
  if (registry === undefined || registry === null) throw new Error('ctx.sessionProjections is not installed after fiber.await(); the projection registry service moved')
  const definition = (key) => ({
    key,
    stateVersion: 0,
    stateSchema: z.number(),
    init: () => 0,
    apply: (state) => state + 1,
    wire: { viewSchema: z.number(), view: (state) => state },
  })
  return { ctx, registry, definition }
}

async function contractRegister(dsh) {
  const { registry, definition } = await makeRegistry(dsh)
  const key = `drill-register-${process.pid}-${Date.now().toString(36)}`
  const ret = registry.register(definition(key))
  if (typeof ret !== 'function') throw new Error(`register() sync return is ${typeof ret}; the legacy contract is a callable thenable (typeof "function")`)
  if (ret instanceof Promise) throw new Error('register() returns a native Promise; the callable thenable contract (and its sync callable dispose) is gone')
  for (const branch of ['then', 'catch', 'finally']) {
    if (typeof ret[branch] !== 'function') throw new Error(`register() sync return is not a thenable: .${branch} is ${typeof ret[branch]}`)
  }
  const handle = await ret
  const methods = { dispose: typeof handle?.dispose, stateOf: typeof handle?.stateOf, readerFor: typeof handle?.readerFor }
  const missing = Object.entries(methods).filter(([, type]) => type !== 'function').map(([name]) => name)
  if (missing.length > 0) throw new Error(`awaited registration handle is missing ${missing.join(', ')}; the handle contract is gone`)
  await handle.dispose() // 行为级：dispose 真的能 await 完
  return {
    sync: { typeof: typeof ret, isPromise: false, thenable: ['then', 'catch', 'finally'] },
    handle: methods,
    note: 'a real ctx.plugin() registry is used, not a mock',
  }
}

// ---------------------------------------------------------------------------
// 契约 5：fork 标记 session/end-seed {inherited:true}，且 cut = 最后一个标记的 seq
// ---------------------------------------------------------------------------

async function contractForkMarker(dsh) {
  const sessionModule = await loadFromInstall(dsh, '@deepseek-ai/dsh-session')
  const { Session } = sessionModule
  if (typeof Session !== 'function') throw new Error('@deepseek-ai/dsh-session no longer exports the Session constructor')
  const stamp = `${process.pid}-${Date.now().toString(36)}`
  const identity = (name) => `drill-${stamp}-${name}`
  const headerOf = (id) => ({ version: 4, id, createdAt: Date.now(), isSeeded: true })

  const base = new Session(identity('base'))
  base.append('turn/start', { turn: 1 })
  base.append('turn/end', { turn: 1 })

  // 第一次 fork：构造器必须把继承标记 append 到种子末尾。
  const seed1 = base.snapshotEvents()
  const child1Id = identity('child1')
  const child1 = new Session(child1Id, seed1, headerOf(child1Id), 'snapshot', seed1.length)
  const events1 = child1.snapshotEvents()
  const marker1 = events1.at(-1)
  if (!(marker1?.type === 'session/end-seed' && marker1?.data?.inherited === true)) {
    throw new Error(`seeded Session constructor no longer appends "session/end-seed {inherited:true}" as the last seed event; last event was ${preview(marker1)}`)
  }

  // 让 child1 长出 live 事件后再被 fork 一次：种子里就带了第 1 个继承标记，
  // 构造器会在末尾 append 第 2 个——这正是 135 个 seeded 里 67 个「≥2 标记」的形状。
  child1.append('turn/start', { turn: 2 })
  child1.append('turn/end', { turn: 2 })
  const seed2 = child1.snapshotEvents()
  const child2Id = identity('child2')
  const child2 = new Session(child2Id, seed2, headerOf(child2Id), 'snapshot', seed2.length)
  const events2 = child2.snapshotEvents()
  const last = events2.at(-1)
  if (!(last?.type === 'session/end-seed' && last?.data?.inherited === true)) {
    throw new Error(`second re-seed did not end with "session/end-seed {inherited:true}"; last event was ${preview(last)}`)
  }
  const inheritedMarkers = events2.filter((event) => event?.type === 'session/end-seed' && event?.data?.inherited === true)
  if (inheritedMarkers.length < 2) throw new Error(`fixture expected at least 2 inherited markers, got ${inheritedMarkers.length}`)
  // cut 的语义 = 最后一个继承标记的 seq（不是第一个）。缓存里的 inheritedEventCount 与这里同义。
  if (child2.inheritedEventCount !== last.seq) {
    throw new Error(`inheritedEventCount is ${String(child2.inheritedEventCount)} but the LAST inherited marker is at seq ${String(last.seq)}; cut must be the last marker's seq`)
  }
  if (child2.inheritedEventCount === inheritedMarkers[0].seq) {
    throw new Error(`inheritedEventCount equals the FIRST marker's seq ${String(inheritedMarkers[0].seq)}; first-marker semantics are back`)
  }
  // 行为级反向断言：把「第一个标记」当 cut 交给构造器必须被拒绝（DSH 自己保证 last-marker 语义）。
  const child3Id = identity('child3')
  let rejected = false
  let rejectionMessage = ''
  try {
    new Session(child3Id, events2, headerOf(child3Id), 'snapshot', inheritedMarkers[0].seq)
  } catch (error) {
    rejected = true
    rejectionMessage = String(error?.message ?? error)
  }
  if (!rejected) throw new Error('the Session constructor accepted the FIRST inherited marker as its inherited cut; last-marker semantics are gone')
  if (!/final inherited marker/u.test(rejectionMessage)) {
    throw new Error(`the first-marker cut was rejected but with an unrelated message: ${preview(rejectionMessage, 240)}`)
  }
  return {
    marker: 'session/end-seed {inherited:true}',
    multiMarkerFixture: inheritedMarkers.length,
    inheritedEventCount: child2.inheritedEventCount,
    lastMarkerSeq: last.seq,
    firstMarkerSeq: inheritedMarkers[0].seq,
    constructorRejectsFirstMarker: true,
    note: 'the corpus-side "67 of 135 seeded have >=2 markers" is reported by --corpus? no: marker counts need a full log scan, which --corpus does not do; this fixture pins the semantics without scanning',
  }
}

// ---------------------------------------------------------------------------
// 契约 6：snapshot(session, keys) 仍接受活的 Session，返回 asOfSeq + values
// ---------------------------------------------------------------------------

async function contractSnapshotLive(dsh) {
  const { registry, definition } = await makeRegistry(dsh)
  const sessionModule = await loadFromInstall(dsh, '@deepseek-ai/dsh-session')
  const { Session } = sessionModule
  if (typeof Session !== 'function') throw new Error('@deepseek-ai/dsh-session no longer exports the Session constructor')
  const key = `drill-snapshot-${process.pid}-${Date.now().toString(36)}`
  const handle = await registry.register(definition(key))
  const live = new Session(`drill-live-${process.pid}-${Date.now().toString(36)}`)
  live.append('turn/start', { turn: 1 })
  live.append('turn/end', { turn: 1 })
  const snapshot = registry.snapshot(live, [key])
  if (typeof snapshot?.asOfSeq !== 'number') throw new Error(`snapshot(live Session, [key]).asOfSeq is ${typeof snapshot?.asOfSeq}; expected a number`)
  if (snapshot.values === null || typeof snapshot.values !== 'object') throw new Error(`snapshot(live Session, [key]).values is ${preview(snapshot.values)}; expected an object`)
  if (!Object.hasOwn(snapshot.values, key)) throw new Error(`snapshot(live Session, [key]).values has no ${JSON.stringify(key)}: ${preview(snapshot.values)}; the live-Session read path may now require a readonly view`)
  // 行为级：fold 真的跑过我们 append 的 2 个事件（apply 每个事件 +1）。
  if (snapshot.values[key] !== 2) {
    throw new Error(`snapshot folded ${preview(snapshot.values[key])} into the registered unit; expected 2 (one per appended event) — the live Session read path changed semantics`)
  }
  await handle.dispose()
  return {
    asOfSeq: snapshot.asOfSeq,
    sessionSeq: live.seq,
    value: snapshot.values[key],
    keys: Object.keys(snapshot.values),
    note: 'the live Session is a plain in-process Session (no storage, no DSH boot)',
  }
}

// ---------------------------------------------------------------------------
// --corpus：只报不断言（每次现算，走投影缓存，不做全量日志扫描）
// ---------------------------------------------------------------------------

const ZSTD_MAGIC = 4247762216
const HEAD_BYTES = 64 * 1024
const LOG_FILE_RE = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/u

/** 扫描 buffer 里完整的 zstd 帧（不解压），用于只读每个会话日志的第一帧（header）。 */
function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`bad zstd magic at ${offset}`)
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) throw new Error(`reserved zstd header bit at ${offset - 1}`)
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) throw new Error(`reserved zstd block type at ${offset - 3}`)
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames }
}

/** 只读会话日志第一帧（header JSON），不整份解压。 */
function readSessionHeader(session) {
  const handle = openSync(session.file, 'r')
  try {
    const slice = Buffer.allocUnsafe(HEAD_BYTES)
    const read = readSync(handle, slice, 0, HEAD_BYTES, 0)
    if (!session.file.endsWith('.zstd')) {
      // 旧格式（没有 zstd 帧）也最多只读前 64 KiB：header 是第一行，绝不整份读日志。
      const text = slice.subarray(0, read).toString('utf8')
      const newline = text.indexOf('\n')
      return JSON.parse(newline < 0 ? text : text.slice(0, newline))
    }
    const buffer = slice.subarray(0, read)
    const { frames } = scanZstdFrames(buffer)
    if (frames.length === 0) throw new Error('no complete zstd frame in the first 64 KiB')
    const text = zstdDecompressSync(buffer.subarray(frames[0].start, frames[0].end)).toString('utf8')
    const newline = text.indexOf('\n')
    return JSON.parse(newline < 0 ? text : text.slice(0, newline))
  } finally {
    closeSync(handle)
  }
}

/** 枚举 $DSH_HOME/sessions/<project>/<session>/<log>，每个会话取最高版本的日志文件。 */
function discoverSessions(sessionsRoot) {
  const sessions = []
  let projectDirs = 0
  for (const project of readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    projectDirs += 1
    const projectPath = join(sessionsRoot, project.name)
    for (const entry of readdirSync(projectPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(projectPath, entry.name)
      let best
      for (const file of readdirSync(dir)) {
        const match = LOG_FILE_RE.exec(file)
        if (match === null) continue
        const version = match[1] === undefined ? -1 : Number(match[1])
        const candidate = { file: join(dir, file), version, name: file }
        if (best === undefined || candidate.version > best.version) best = candidate
      }
      sessions.push({ id: entry.name, dir, log: best })
    }
  }
  return { sessions, projectDirs }
}

function readProjectionCache(cacheRoot) {
  const records = new Map()
  let files = 0
  let parseErrors = 0
  for (const file of readdirSync(cacheRoot)) {
    if (!file.endsWith('.json')) continue
    files += 1
    try {
      const document = JSON.parse(readFileSync(join(cacheRoot, file), 'utf8'))
      const record = document?.record
      if (record === undefined || typeof record !== 'object') continue
      records.set(file.slice(0, -'.json'.length), record)
    } catch {
      parseErrors += 1
    }
  }
  return { records, files, parseErrors }
}

function reportCorpus(asJson) {
  const started = performance.now()
  const home = resolveDshHome()
  const sessionsRoot = join(home, 'sessions')
  const cacheRoot = join(home, 'storages', 'session_projcache', 'sessions')
  const sessionsExists = existsSync(sessionsRoot)
  const cacheExists = existsSync(cacheRoot)
  if (!sessionsExists && !cacheExists) {
    console.error(`drill --corpus: neither ${sessionsRoot} nor ${cacheRoot} exists; set DSH_HOME to a real (or copied) DSH home`)
    return 2
  }

  const report = {
    mode: 'corpus',
    generatedAt: new Date().toISOString(),
    dshHome: home,
    sessionsRoot,
    cacheRoot,
    notes: [
      'report-only: no PASS/FAIL; counts are recomputed on every run and never hard-coded (the corpus grows).',
      'cut (inheritedEventCount) comes from the projection cache: it is the seq of the LAST session/end-seed {inherited:true} marker (first-marker would undercount; 67 of 135 seeded in 2026-12-07 probe had >=2 markers).',
      'the header-parent vs inherited-prefix split needs each session header (first 64 KiB of its log); the cut and seeded flags do not.',
      'no full log scan: the authoritative full scan costs ~4.7 s and ~2.5 GB RSS on the 2026-12-07 corpus, which would blow the drill budget.',
    ],
  }

  // 会话目录与 header（header parent 分解需要）
  const headers = new Map()
  const formatVersions = {}
  const origin = {}
  const originSeeded = {}
  let headerErrors = 0
  const headerErrorSamples = []
  let sessionsMs = 0
  let headersMs = 0
  if (sessionsExists) {
    const t0 = performance.now()
    const { sessions, projectDirs } = discoverSessions(sessionsRoot)
    sessionsMs = performance.now() - t0
    const t1 = performance.now()
    for (const session of sessions) {
      formatVersions[session.log?.name ?? '(no log file)'] = (formatVersions[session.log?.name ?? '(no log file)'] ?? 0) + 1
      if (session.log === undefined) {
        headerErrors += 1
        if (headerErrorSamples.length < 5) headerErrorSamples.push({ session: session.id, error: 'no session log file' })
        continue
      }
      try {
        const header = readSessionHeader(session.log)
        headers.set(session.id, header)
        const key = header.origin === undefined ? '(absent)' : String(header.origin)
        origin[key] = (origin[key] ?? 0) + 1
        if (header.isSeeded === true) originSeeded[key] = (originSeeded[key] ?? 0) + 1
      } catch (error) {
        headerErrors += 1
        if (headerErrorSamples.length < 5) headerErrorSamples.push({ session: session.id, error: String(error?.message ?? error) })
      }
    }
    headersMs = performance.now() - t1
    report.corpus = {
      projectDirs,
      sessionDirs: sessions.length,
      headersRead: headers.size,
      headerErrors,
      headerErrorSamples,
      formatVersions,
    }
    report.origin = { allHeaders: origin, seededHeaders: originSeeded }
  } else {
    report.corpus = { projectDirs: 0, sessionDirs: 0, headersRead: 0, headerErrors: 0, note: `sessions root ${sessionsRoot} does not exist` }
    report.origin = { allHeaders: {}, seededHeaders: {} }
  }

  // 投影缓存（cut 与 sessionGit 视图）
  let cacheMs = 0
  let cache
  if (cacheExists) {
    const t0 = performance.now()
    cache = readProjectionCache(cacheRoot)
    cacheMs = performance.now() - t0
  } else {
    cache = { records: new Map(), files: 0, parseErrors: 0 }
  }

  const stateVersions = {}
  const counts = {
    cacheFiles: cache.files,
    cacheParseErrors: cache.parseErrors,
    seeded: 0,
    seededHeaderCrossCheck: 0,
    cutPositive: 0,
    cutZero: 0,
    cutMissing: 0,
    identified: 0,
    byHeaderParent: 0,
    byInheritedPrefix: 0,
    unidentified: 0,
    unidentifiedSamples: [],
    danglingParents: 0,
    danglingSamples: [],
    cutPositiveWithoutHeader: 0,
  }
  const knownIds = new Set([...headers.keys()].map(bareId))
  for (const header of headers.values()) {
    if (header.isSeeded === true) counts.seededHeaderCrossCheck += 1
    if (typeof header.id === 'string') knownIds.add(bareId(header.id))
  }
  for (const [id, record] of cache.records) {
    const identity = record?.identity ?? {}
    const row = record?.rows?.['sessionGit']
    if (row !== undefined) stateVersions[String(row.ver)] = (stateVersions[String(row.ver)] ?? 0) + 1
    if (identity.isSeeded !== true) continue
    counts.seeded += 1
    const cut = Number(identity.inheritedEventCount ?? 0)
    if (identity.inheritedEventCount === undefined) {
      counts.cutMissing += 1
      continue
    }
    if (cut === 0) {
      counts.cutZero += 1
      continue
    }
    counts.cutPositive += 1
    const header = headers.get(id) ?? headers.get(bareId(id))
    if (header === undefined) {
      counts.cutPositiveWithoutHeader += 1
    }
    const headerParent =
      header !== undefined && typeof header.parentSession === 'string' && header.parentSession !== '' ? header.parentSession : undefined
    const value = row?.val ?? {}
    const cacheParent =
      typeof value.seedFrom === 'string' && value.seedFrom !== ''
        ? value.seedFrom
        : typeof value.seedOwner === 'string' && value.seedOwner !== ''
          ? value.seedOwner
          : undefined
    if (headerParent !== undefined) counts.byHeaderParent += 1
    else if (cacheParent !== undefined) counts.byInheritedPrefix += 1
    else {
      counts.unidentified += 1
      if (counts.unidentifiedSamples.length < 5) counts.unidentifiedSamples.push({ id, cut, stateVersion: row?.ver })
    }
    const parent = headerParent ?? cacheParent
    if (parent !== undefined && !knownIds.has(bareId(parent))) {
      counts.danglingParents += 1
      if (counts.danglingSamples.length < 5) counts.danglingSamples.push({ id, parent })
    }
  }
  counts.identified = counts.byHeaderParent + counts.byInheritedPrefix
  report.counts = counts
  report.sessionGitStateVersions = stateVersions
  report.cost = {
    sessionsMs: round1(sessionsMs),
    headersMs: round1(headersMs),
    cacheMs: round1(cacheMs),
    totalMs: round1(performance.now() - started),
  }
  report.notes.push(
    `cut source: ${cacheExists ? 'projection cache' : 'UNAVAILABLE (cache root missing) — seeded&&cut>0 cannot be computed'}; denominator is seeded&&cut>0 = ${counts.cutPositive}.`,
    'a fresh run can legitimately differ from an older reading: the corpus grows while people keep using DSH.',
  )

  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    return sessionsExists || cacheExists ? 0 : 2
  }

  const lines = []
  lines.push(`== drill --corpus（只报不断言；每次现算；${report.generatedAt}）==`)
  lines.push(`DSH_HOME: ${home}`)
  if (sessionsExists) {
    lines.push(`sessions: ${report.corpus.sessionDirs} dirs / ${report.corpus.headersRead} headers (${report.corpus.headerErrors} errors) / ${report.corpus.projectDirs} project dirs`)
    if (report.corpus.headerErrors > 0 && report.corpus.headerErrorSamples.length > 0) {
      lines.push(`  header error sample: ${preview(JSON.stringify(report.corpus.headerErrorSamples[0]), 200)}`)
    }
  } else {
    lines.push(`sessions: unavailable (${sessionsRoot} does not exist)`)
  }
  lines.push(`cache:    ${cache.files} files (${cache.parseErrors} parse errors)${cacheExists ? '' : '  [cache root missing]'}`)
  lines.push(`seeded: ${counts.seeded} (header cross-check: ${counts.seededHeaderCrossCheck})   seeded && cut>0: ${counts.cutPositive}   cut=0: ${counts.cutZero}   cut missing: ${counts.cutMissing}`)
  const identifiedRate = counts.cutPositive === 0 ? '—' : `${((counts.identified / counts.cutPositive) * 100).toFixed(1)}%`
  lines.push(`identified: ${counts.identified}/${counts.cutPositive} (${identifiedRate})`)
  lines.push(`  by header parent:     ${counts.byHeaderParent}`)
  lines.push(`  by inherited prefix:  ${counts.byInheritedPrefix}`)
  lines.push(`unidentified: ${counts.unidentified}   dangling parents: ${counts.danglingParents}   cut>0 without header: ${counts.cutPositiveWithoutHeader}`)
  const originText = Object.entries(report.origin.allHeaders).map(([key, value]) => `${key} ${value}`).join(', ')
  lines.push(`origin (all headers): ${originText === '' ? '—' : originText}`)
  const versionText = Object.entries(stateVersions).map(([version, value]) => `v${version} ×${value}`).join(', ')
  lines.push(`sessionGit row stateVersion: ${versionText === '' ? '—' : versionText}`)
  lines.push(`cost: sessions ${report.cost.sessionsMs} ms + headers ${report.cost.headersMs} ms + cache ${report.cost.cacheMs} ms = ${report.cost.totalMs} ms`)
  for (const note of report.notes) lines.push(`note: ${note}`)
  process.stdout.write(`${lines.join('\n')}\n`)
  return sessionsExists || cacheExists ? 0 : 2
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const known = new Set(['--fast', '--full', '--json', '--corpus', '--help', '-h'])
  const unknown = argv.filter((argument) => !known.has(argument))
  if (unknown.length > 0) {
    console.error(`drill: unknown argument(s): ${unknown.join(' ')}\n\n${USAGE}`)
    process.exit(2)
  }
  return {
    fast: argv.includes('--fast'),
    full: argv.includes('--full'),
    json: argv.includes('--json'),
    corpus: argv.includes('--corpus'),
    help: argv.includes('--help') || argv.includes('-h'),
  }
}

async function runDrill(args) {
  const started = performance.now()
  const mode = args.full ? 'full' : 'fast'
  const assertions = []
  const dsh = resolveInstalledDsh()

  if (!dsh.ok) {
    const reason = dsh.reason
    const skipped = ['gate-not-skipped', 'version-out-of-process', 'cache-snapshot-behavior', 'register-thenable-contract', 'fork-marker-and-cut', 'snapshot-live-session']
    if (mode === 'full') skipped.push('diagnostics-no-selected-bundle-error')
    for (const id of skipped) assertions.push({ id, verdict: 'SKIP', ms: 0, detail: reason })
  } else {
    await collect(assertions, 'gate-not-skipped', () => contractGate(dsh))
    await collect(assertions, 'version-out-of-process', () => contractVersion(dsh))
    await collect(assertions, 'cache-snapshot-behavior', () => contractCache(dsh))
    await collect(assertions, 'register-thenable-contract', () => contractRegister(dsh))
    await collect(assertions, 'fork-marker-and-cut', () => contractForkMarker(dsh))
    await collect(assertions, 'snapshot-live-session', () => contractSnapshotLive(dsh))
    if (mode === 'full') await collect(assertions, 'diagnostics-no-selected-bundle-error', () => contractDiagnostics(dsh))
  }
  assertions.push({
    id: 'no-new-deprecation-warn',
    verdict: 'MANUAL',
    ms: 0,
    detail: 'needs a full `dsh web` boot + a 30 s observation window + a baseline deprecation-warn corpus; a <=3 s drill cannot observe it. It is NOT in --fast on purpose. Verified 2026-12-07: registry-level stateOf is only reached when a user runs merge (lib/commands.js:145, lib/tools.js:89), so an idle 30 s boot would not trigger it either; ~/.dsh/logs/startup-*.log is written only on startup failure. Treat as soak/manual.',
  })

  const pass = assertions.filter((assertion) => assertion.verdict === 'PASS').length
  const fail = assertions.filter((assertion) => assertion.verdict === 'FAIL').length
  const skip = assertions.filter((assertion) => assertion.verdict === 'SKIP').length
  const manual = assertions.filter((assertion) => assertion.verdict === 'MANUAL').length
  const totalMs = round1(performance.now() - started)
  const budgetMs = mode === 'full' ? FULL_BUDGET_MS : FAST_BUDGET_MS
  const exitCode = fail > 0 ? 1 : skip > 0 || pass === 0 ? 2 : 0
  return {
    drill: PLUGIN,
    version: MANIFEST.version,
    mode,
    generatedAt: new Date().toISOString(),
    node: process.version,
    dshHome: resolveDshHome(),
    profile: profileName(),
    dsh: dsh.ok
      ? { found: true, bin: dsh.spawnBin ?? null, installDir: dsh.installDir, installVersion: dsh.manifest.version, enginesDsh: MANIFEST.engines?.dsh }
      : { found: false, reason: dsh.reason },
    assertions,
    summary: { pass, fail, skip, manual, totalMs, budgetMs, exceededBudget: totalMs > budgetMs, exitCode },
  }
}

function printHuman(report) {
  const lines = []
  const dshText = report.dsh.found ? `${String(report.dsh.installVersion)} @ ${report.dsh.installDir}` : `NOT FOUND (${report.dsh.reason})`
  lines.push(`drill ${report.drill}@${report.version} · ${report.mode} · node ${report.node}`)
  lines.push(`DSH: ${dshText}`)
  lines.push(`DSH_HOME: ${report.dshHome} · profile: ${report.profile}${report.dsh.found ? ` · engines.dsh: ${String(report.dsh.enginesDsh)}` : ''}`)
  lines.push('')
  for (const assertion of report.assertions) {
    const detail = typeof assertion.detail === 'string' ? assertion.detail : preview(assertion.detail, 220)
    const prefix = `${assertion.verdict.padEnd(6)} ${String(assertion.ms).padStart(7)} ms  ${assertion.id.padEnd(34)} `
    // MANUAL 的说明较长：换行缩进续排，保证「为什么它进不了 --fast」在每次运行时都看得到。
    const wrapped = assertion.verdict === 'MANUAL' ? detail.replace(/(.{1,150})(?:\s|$)/gu, (_, chunk) => `${chunk.trim()}\n${' '.repeat(prefix.length)}`) : detail
    lines.push(`${prefix}${wrapped}`)
  }
  lines.push('')
  const summary = report.summary
  lines.push(`drill: ${summary.pass} PASS, ${summary.fail} FAIL, ${summary.skip} SKIP, ${summary.manual} MANUAL · ${summary.totalMs} ms (${report.mode} budget ${summary.budgetMs} ms)`)
  if (summary.exceededBudget) lines.push(`drill: WARN ${report.mode} run took ${summary.totalMs} ms > budget ${summary.budgetMs} ms; report it, budget is a soft target`)
  if (summary.exitCode === 1) lines.push('drill: FAIL — at least one host contract changed; inspect FAIL rows before moving engines.dsh (README: upgrade drill).')
  if (summary.exitCode === 2) lines.push('drill: NOT VERIFIED — SKIP rows remain (missing DSH / profile not selected / profile not writable). SKIP never counts as PASS. Set DSH_HOME/DSH_BIN to a real environment and re-run.')
  if (summary.exitCode === 0) lines.push('drill: all host contracts hold on this runtime.')
  lines.push('drill: MANUAL not covered: "no new deprecation warn after startup" needs boot + 30 s soak; run it separately, never as a fake green.')
  process.stdout.write(`${lines.join('\n')}\n`)
}

const args = parseArgs(process.argv.slice(2))
if (args.help) {
  process.stdout.write(USAGE)
  process.exit(0)
}
if (args.corpus) {
  process.exit(reportCorpus(args.json))
}
const drillReport = await runDrill(args)
if (args.json) process.stdout.write(`${JSON.stringify(drillReport, null, 2)}\n`)
else printHuman(drillReport)
process.exit(drillReport.summary.exitCode)
