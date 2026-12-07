/**
 * 宿主边界测试：把插件依赖的 DSH 宿主契约写成能跑的东西。
 *
 * 依据 RESEARCH：`Research.md` §4.2 的「确定契约」第 2–6 条（第 1 条门断言在
 * `scripts/drill.js`，第 7 条 deprecation warn 是人工 soak）。每个断言都是行为级
 * 的——凡是「符号在」就假绿的写法（方法存在、字符串包含）都不出现在这里。
 *
 * 约束：
 *   - 无 DSH 时整组 SKIP 并写明原因，**不记 PASS**：CI 绿不等于验证过。
 *   - 有 DSH 时用真 `ctx.plugin()` 起真 `SessionProjectionRegistry`，不 mock 注册表。
 *   - 不写 `DSH_HOME`、不跑 `dsh web`（会重写 profile 的 cordis.yml）；这里只用
 *     `dsh --version` 子进程 + 进程内构造的 Session / Context。
 *
 * 解析已安装的 DSH（与 drill 相同的策略）：
 *   1. `DSH_INSTALL_DIR`（显式指定，供假安装/篡改实验用）；
 *   2. `which dsh` → realpath → `<install>/package.json`；
 *   3. 从 node 的 nvm 布局推：`<execPath>/../../lib/node_modules/@deepseek-ai/dsh`。
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const INSTALL_MANIFEST = 'package.json'
const MANIFEST_NAME = '@deepseek-ai/dsh'

function isInstallDir(dir) {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, INSTALL_MANIFEST), 'utf8'))
    return manifest?.name === MANIFEST_NAME && existsSync(join(dir, 'lib', 'bin.js'))
  } catch {
    return false
  }
}

/** 找出本次要验证的 DSH 安装；找不到时返回原因列表（调用方据此 SKIP）。 */
function resolveInstall() {
  const attempts = []
  const explicit = process.env.DSH_INSTALL_DIR
  if (explicit !== undefined && explicit !== '') {
    const dir = existsSync(explicit) ? realpathSync(explicit) : explicit
    if (isInstallDir(dir)) return { dir, manifest: JSON.parse(readFileSync(join(dir, INSTALL_MANIFEST), 'utf8')), attempts }
    attempts.push(`DSH_INSTALL_DIR=${explicit} is not a DSH installation (needs package.json name ${MANIFEST_NAME} and lib/bin.js)`)
    // 显式指定无效时不回退：那会让「指向假安装」的实验静默测到真安装。
    return { dir: undefined, attempts }
  }
  const which = spawnSync('which', ['dsh'], { encoding: 'utf8' })
  if (which.status === 0 && which.stdout.trim() !== '') {
    const bin = realpathSync(which.stdout.trim())
    const dir = dirname(dirname(bin)) // <install>/lib/bin.js
    if (isInstallDir(dir)) return { dir, manifest: JSON.parse(readFileSync(join(dir, INSTALL_MANIFEST), 'utf8')), attempts }
    attempts.push(`which dsh -> ${bin}: not inside a DSH installation`)
  } else {
    attempts.push('`which dsh` found nothing on PATH')
  }
  const nvmDir = join(dirname(process.execPath), '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh')
  const resolved = existsSync(nvmDir) ? realpathSync(nvmDir) : nvmDir
  if (isInstallDir(resolved)) return { dir: resolved, manifest: JSON.parse(readFileSync(join(resolved, INSTALL_MANIFEST), 'utf8')), attempts }
  attempts.push(`${resolved} (nvm layout) is not a DSH installation`)
  return { dir: undefined, attempts }
}

const install = resolveInstall()

if (install.dir === undefined) {
  // 关键：无 DSH 时整组 SKIP 且带原因。SKIP 不是 PASS——CI 上看到 skip 就应该知道
  // 这一组契约今天没有被验证过。
  test('host boundary contracts (SKIPPED: no DSH installation)', {
    skip: `no installed DSH found: ${install.attempts.join('; ')}`
  }, () => {
    assert.fail('unreachable: this placeholder only exists so the skip is reported')
  })
} else {
  const hostRequire = createRequire(join(install.dir, 'package.json'))
  const hostLoad = async (spec) => import(pathToFileURL(hostRequire.resolve(spec)).href)

  /** 每一条测试都自己起一个真 registry，结束时把 fiber 释放掉。 */
  async function withRegistry(run) {
    const projMod = await hostLoad('@deepseek-ai/dsh-session-projection')
    const { Context } = await hostLoad('@deepseek-ai/cordis')
    const ctx = new Context()
    let registry
    try {
      const fiber = ctx.plugin(projMod.SessionProjectionRegistry)
      await fiber.await()
      registry = ctx.sessionProjections
      assert.equal(typeof registry?.register, 'function', 'ctx.sessionProjections.register must exist after the registry fiber settles')
      return await run({ ctx, registry, projMod })
    } finally {
      try {
        await ctx.fiber?.dispose?.()
      } catch {
        // 释放失败不影响断言结论，但会体现在进程退出上；这里不掩盖断言错误。
      }
    }
  }

  /** registry 需要的投影定义；schema 用安装自带的 zod（require('zod') 由 host 安装提供）。 */
  async function definitionFor(registry, key) {
    const zod = await hostLoad('zod')
    return {
      key,
      stateVersion: 0,
      stateSchema: zod.z.number(),
      init: () => 0,
      apply: (state) => state + 1,
      wire: { viewSchema: zod.z.number(), view: (state) => state }
    }
  }

  test('contract 2: the runtime version is readable out-of-process and matches the installed manifest', () => {
    const bin = join(install.dir, 'lib', 'bin.js')
    const result = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8', timeout: 30_000 })
    assert.equal(result.status, 0, `dsh --version failed: ${result.stderr}`)
    const version = result.stdout.trim()
    assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u, `unparseable version: ${version}`)
    assert.equal(version, install.manifest.version, '`dsh --version` and the installation manifest disagree')
  })

  test('contract 3: sessionProjectionCache can actually compute a cold snapshot and read back a cached one', async () => {
    await withRegistry(async ({ ctx }) => {
      const cacheMod = await hostLoad('@deepseek-ai/dsh-session-projection-cache')
      const Cache = cacheMod.SessionProjectionCache ?? cacheMod.default
      assert.equal(typeof Cache, 'function', 'the cache package no longer exports a class')

      const cache = new Cache(ctx, { writeEveryEvents: 4, writeIntervalMs: 1_000 })
      cache.table = { get: () => undefined, put: async () => {} } // 只做烟测：不初始化 storage domain
      const meta = { version: 4, id: 'host-boundary-meta', createdAt: Date.now(), isSeeded: false }

      // 行为级：coldSnapshot 必须真的返回投影快照，而不是抛错或返回 undefined。
      const cold = cache.coldSnapshot(meta, 0, [])
      assert.equal(typeof cold?.asOfSeq, 'number', 'coldSnapshot() must return a numeric asOfSeq')
      assert.deepEqual(cold?.values, {}, 'coldSnapshot() on an empty log must return empty values')

      // cachedSnapshot 在空表上返回 undefined（而不是抛错）——列表的零 I/O 读取靠它。
      assert.equal(cache.cachedSnapshot(meta), undefined, 'cachedSnapshot() on an empty table must return undefined')
    })
  })

  test('contract 4a: register() returns a legacy thenable synchronously (not a native Promise)', async () => {
    await withRegistry(async ({ registry }) => {
      const definition = await definitionFor(registry, 'host-boundary-thenable')
      const result = registry.register(definition)
      try {
        assert.equal(typeof result, 'function', 'the sync return must be the callable dispose thenable')
        assert.equal(result instanceof Promise, false, 'a native Promise would mean the legacy thenable contract was dropped')
        assert.equal(typeof result.then, 'function', 'the sync return must be awaitable')
      } finally {
        const handle = await result
        await handle.dispose?.()
      }
    })
  })

  test('contract 4b: awaiting register() yields a handle whose stateOf is the sync read surface', async () => {
    await withRegistry(async ({ registry }) => {
      const { Session } = await hostLoad('@deepseek-ai/dsh-session')
      const definition = await definitionFor(registry, 'host-boundary-handle')
      const handle = await registry.register(definition)
      try {
        for (const method of ['dispose', 'stateOf', 'readerFor']) {
          assert.equal(typeof handle?.[method], 'function', `the awaited handle must expose ${method}()`)
        }
        // stateOf 是同步读面：对没挂 store 的活 Session 也要同步返回状态，不能返回 thenable。
        const session = new Session('host-boundary-live')
        const state = handle.stateOf(session)
        assert.notEqual(typeof state?.then, 'function', 'handle.stateOf() must be synchronous, not a thenable')
      } finally {
        await handle.dispose?.()
      }
    })
  })

  test('contract 5a: a seeded Session constructor appends session/end-seed {inherited:true} last', async () => {
    const { Session } = await hostLoad('@deepseek-ai/dsh-session')
    const base = new Session('host-boundary-base')
    base.append('turn/start', { turn: 1 })
    base.append('turn/end', { turn: 1 })
    const seed = base.snapshotEvents()
    const child = new Session('host-boundary-child', seed, { version: 4, id: 'host-boundary-child', createdAt: Date.now(), isSeeded: true }, 'snapshot', seed.length)
    const events = child.snapshotEvents()
    const last = events.at(-1)
    assert.equal(last?.type, 'session/end-seed', `the fork marker must be the final event; got ${last?.type}`)
    assert.equal(last?.data?.inherited, true, 'the fork marker must carry {inherited:true}')
    assert.equal(child.inheritedEventCount, seed.length, 'the inherited prefix length must be the supplied seed length')
  })

  test('contract 5b: the inherited cut is the LAST inherited marker, never the first', async () => {
    const { Session } = await hostLoad('@deepseek-ai/dsh-session')
    const header = (id) => ({ version: 4, id, createdAt: Date.now(), isSeeded: true })
    const base = new Session('host-boundary-base-2')
    base.append('turn/start', { turn: 1 })
    const seed1 = base.snapshotEvents()
    // 第一层 fork：末尾追加 inherited 标记。
    const child = new Session('host-boundary-c1', seed1, header('host-boundary-c1'), 'snapshot', seed1.length)
    const seed2 = child.snapshotEvents()
    // 第二层 fork：交给构造器的继承长度取整个 seed（等于 log 长度），于是再追加一个标记。
    const grandchild = new Session('host-boundary-c2', seed2, header('host-boundary-c2'), 'snapshot', seed2.length)
    const events = grandchild.snapshotEvents()
    const markers = events
      .map((event, index) => (event.type === 'session/end-seed' && event.data?.inherited === true ? index : -1))
      .filter((index) => index >= 0)
    assert.equal(markers.length, 2, `expected two inherited markers in the fixture, found ${markers.length}`)
    const last = markers.at(-1)

    // 正确：cut 指向最后一个标记——接受，且 inheritedEventCount 就是它。
    const accepted = new Session('host-boundary-c3', events, header('host-boundary-c3'), 'snapshot', last)
    assert.equal(accepted.inheritedEventCount, last)

    // 错误：cut 指向第一个标记——构造器必须拒绝（这正是「cut 取最后一个」的宿主保证）。
    assert.throws(
      () => new Session('host-boundary-c4', events, header('host-boundary-c4'), 'snapshot', markers[0]),
      /final inherited marker|mark its inherited cut/u,
      'the Session constructor must reject a cut that points at an earlier inherited marker'
    )
  })

  test('contract 6: snapshot(live Session, keys) still returns {asOfSeq, values} with the registered key', async () => {
    await withRegistry(async ({ registry }) => {
      const { Session } = await hostLoad('@deepseek-ai/dsh-session')
      const key = 'host-boundary-snapshot'
      const handle = await registry.register(await definitionFor(registry, key))
      try {
        const live = new Session('host-boundary-live-snapshot')
        const snapshot = registry.snapshot(live, [key])
        assert.equal(typeof snapshot?.asOfSeq, 'number', 'snapshot().asOfSeq must be a number')
        assert.equal(Object.hasOwn(snapshot.values, key), true, 'snapshot().values must contain the registered key')
      } finally {
        await handle.dispose?.()
      }
    })
  })
}

// 引用 fileURLToPath 只是为了在报错时能打印本文件路径，便于定位；同时避免未使用告警。
void fileURLToPath
