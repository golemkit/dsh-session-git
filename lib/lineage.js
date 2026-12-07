/**
 * 会话血缘：谁从谁分叉、在第几个事件处分叉、两个会话共享多长的历史。
 *
 * - 头部列表来自 sessionQuery.listSessions（不读日志，开销很小），按 TTL 缓存；
 *   新建的会话通过 session/created 立刻补进来。
 * - 父会话优先读 header.parentSession（子 agent 会写这个字段）；没有就看
 *   sessionGit 投影里的 seed 来源——DSH 0.2.2 起用户 fork 不再写 parentSession，
 *   只复制继承前缀，父会话得从「继承前缀里最后一条本属于父会话的事件」认出来，
 *   这件事投影已经顺手做了，这里只读投影快照。投影缓存还没热时，后台补读一次日志。
 * - 切点（inheritedEventCount）在 fork 时就固定了，算过一次就一直缓存。
 * - 标题和 sessionGit 视图：存活会话读投影注册表，冷会话读投影缓存（零 I/O），
 *   都没有时才回退到读整份日志。
 */

import { PROJECTION_KEY, seedParentOf, shortId } from './util.js'
import { foldEvents, viewOf } from './projection.js'

const DEFAULT_TTL_MS = 15_000
const SNAPSHOT_KEYS = ['title', PROJECTION_KEY]
const ID_PREFIX_MIN = 4

/**
 * 会话是不是「非用户分支」（子 agent / side 会话等）：不显示、不可作为合并目标。
 *
 * origin 是闭集：0.2.2 只有 'subagent'，0.2.3-alpha.4 起加宽出 'side'。闭集加宽
 * 不产生签名 diff，只认 'subagent' 会让新成员落进「用户 fork」的默认分支，所以
 * 规则改成「origin 存在且非空且不是 'user' → 非用户分支」；origin 缺失时才回退
 * 到 delegationDepth（维持旧判断）。
 */
function isNonUserBranch(header) {
  const origin = header?.origin
  if (typeof origin === 'string' && origin !== '') return origin !== 'user'
  return (header?.delegationDepth ?? 0) > 0
}

function nodeOf(header, live, seedParent) {
  const headerParent = typeof header.parentSession === 'string' && header.parentSession !== '' ? header.parentSession : undefined
  return {
    id: header.id,
    parent: headerParent ?? seedParent,
    // 父会话不是 header 写的，而是从继承前缀认出来的（种子分支）。
    inferred: headerParent === undefined && seedParent !== undefined,
    subagent: isNonUserBranch(header),
    cwd: typeof header.cwd === 'string' ? header.cwd : undefined,
    createdAt: typeof header.createdAt === 'number' ? header.createdAt : 0,
    header,
    live
  }
}

function byCreation(a, b) {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

function bareId(id) {
  return String(id).replace(/^session-/u, '').toLowerCase()
}

export class LineageIndex {
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    this.nodes = new Map()
    this.children = undefined
    this.cuts = new Map()
    this.loadedAt = 0
    this.inflight = undefined
    this.inferred = new Map()
    // 每个会话最多补读两次：一次失败（读日志出错）下轮刷新还能再试一次，之后放弃。
    this.attempts = new Map()
    this.hydrating = undefined
    this.stopped = false
  }

  /** 插件卸载后停掉后台补读。 */
  stop() {
    this.stopped = true
  }

  /** 重新列出所有会话的头部。 */
  async refresh() {
    const records = await this.ctx.sessionQuery.listSessions()
    const nodes = new Map()
    for (const record of records) {
      const header = record?.header
      if (typeof header?.id !== 'string') continue
      const live = record.live === true
      nodes.set(header.id, nodeOf(header, live, this.seedParentOf(header, live ? this.ctx.sessions.get(header.id) : undefined)))
    }
    for (const session of this.liveSessions()) {
      if (!nodes.has(session.id)) nodes.set(session.id, nodeOf(session.header, true, this.seedParentOf(session.header, session)))
    }
    this.nodes = nodes
    this.children = undefined
    this.loadedAt = Date.now()
    this.hydrateInBackground()
    return this
  }

  /**
   * 没写 parentSession 的种子分支的父会话：先看投影里的 seed 来源（零 I/O），
   * 认不出就等后台补读日志。
   */
  seedParentOf(header, live) {
    if (header?.isSeeded !== true) return undefined
    if (typeof header.parentSession === 'string' && header.parentSession !== '') return undefined
    const remembered = this.inferred.get(header.id)
    if (remembered !== undefined) return remembered
    const parent = this.seedViewOf(header, live)?.parent
    return typeof parent === 'string' && parent !== '' ? parent : undefined
  }

  /** sessionGit 视图：存活会话读注册表，冷会话读投影缓存。 */
  seedViewOf(header, live) {
    if (live !== undefined) {
      try {
        const view = this.ctx.sessionProjections.snapshot(live, SNAPSHOT_KEYS)?.values?.[PROJECTION_KEY]
        if (view !== undefined) return view
      } catch {
        // 投影还没准备好，退回缓存
      }
    }
    return this.cachedValues(header)?.[PROJECTION_KEY]
  }

  /**
   * 投影缓存里还没有 seed 来源的种子分支：后台补读各自的日志（上限 2 并发），
   * 认出父会话后就地补进索引。只在投影缓存还没热时跑，跑过一次就记住。
   */
  hydrateInBackground() {
    if (this.hydrating !== undefined || this.stopped) return
    const pending = []
    for (const node of this.nodes.values()) {
      if (node.parent !== undefined || node.header?.isSeeded !== true) continue
      if ((this.attempts.get(node.id) ?? 0) >= 2) continue
      // 缓存里已经写下「读过、认不出」的结论：那就别再读一次日志。认不出来是结论，
      // 不是缺数据；每次启动重啃一遍（本机现在 20 多份）只会把启动拖长。
      if (this.concludedUnknown(node)) continue
      pending.push(node.id)
    }
    if (pending.length === 0) return
    this.hydrating = this.hydrate(pending).finally(() => {
      this.hydrating = undefined
    })
  }

  /**
   * 缓存里的当前版本视图已经给出「没有父会话」的结论。
   *
   * v2 的视图一定带 parent 字段：字符串是认出来的父会话，null 是「读了继承前缀，
   * 里面没有能定位父会话的事件」。后者是结论而不是缺数据，所以可以当缓存命中用。
   * 旧版本（v1）的行没有 parent 字段，会被 cachedSnapshot 过滤掉，不会误判。
   */
  concludedUnknown(node) {
    const view = this.seedViewOf(node.header)
    return view !== undefined && Number.isSafeInteger(view.cut) && view.cut > 0 && view.parent === null
  }

  async hydrate(ids) {
    const queue = ids.slice()
    const worker = async () => {
      while (queue.length > 0 && !this.stopped) {
        const id = queue.shift()
        try {
          const read = await this.ctx.sessionQuery.readSession(id)
          this.attempts.set(id, 2)
          const parent = seedParentOf(read.events, read.inheritedEventCount, id)
          if (parent !== undefined) {
            this.inferred.set(id, parent)
            const node = this.nodes.get(id)
            if (node !== undefined && node.parent === undefined) {
              node.parent = parent
              node.inferred = true
              this.children = undefined
            }
          }
          // 日志已经读在手里，顺手把投影写回缓存（见 warmProjection）。
          this.warmProjection(read)
        } catch (error) {
          // 留一次重试机会：下一次刷新再试，还不行就放弃，别每次都去啃同一份坏日志。
          this.attempts.set(id, (this.attempts.get(id) ?? 0) + 1)
          this.ctx.logger?.warn?.(`session-git: 补读 ${id} 的日志失败：${String(error)}`)
        }
      }
    }
    await Promise.all([worker(), worker()])
  }

  /**
   * 把一次日志读取的结果喂给投影缓存——DSH 冷读的官方写回路径。
   *
   * 会话列表对没打开过的会话只读投影缓存（零 I/O）；缓存里没有当前版本的
   * sessionGit 行时，客户端拿不到 parent，这些 fork 在侧栏里就退化成互不相干的
   * 根，而面板只渲染超过一个会话的树。补读日志时顺手写回一次，缓存里的行和
   * 投影自己算出来的完全一样，客户端列表直接就能读到父会话。
   *
   * 写不进去不影响血缘：内存里已经认出来了，只是客户端还得等下一次冷读。
   */
  warmProjection(read) {
    const cut = read?.inheritedEventCount
    if (!Number.isSafeInteger(cut) || cut <= 0) return
    const cache = this.ctx.get('sessionProjectionCache')
    if (typeof cache?.coldSnapshot !== 'function') return
    const header = read.session
    if (header === undefined || typeof header.id !== 'string') return
    try {
      const cached = cache.cachedSnapshot(header, SNAPSHOT_KEYS)?.values?.[PROJECTION_KEY]
      // 已经是当前版本（v2 视图一定带 parent 字段，认不出时是 null）
      if (cached !== undefined && cached.parent !== undefined) return
      cache.coldSnapshot(header, cut, read.events)
    } catch {
      // 缓存写回失败不影响内存里的血缘
    }
  }

  /** 缓存不超过 maxAgeMs 就直接用；并发调用共享同一次读取。 */
  ensure(maxAgeMs = this.ttlMs) {
    if (this.loadedAt > 0 && Date.now() - this.loadedAt <= maxAgeMs) return Promise.resolve(this)
    this.inflight ??= this.refresh().finally(() => {
      this.inflight = undefined
    })
    return this.inflight
  }

  /** 过期时在后台刷新，不等结果（给同步路径用）。 */
  touch() {
    if (this.inflight === undefined && Date.now() - this.loadedAt > this.ttlMs) this.ensure().catch(() => {})
  }

  get ready() {
    return this.loadedAt > 0
  }

  /** 新会话创建时补进索引。 */
  add(header) {
    if (typeof header?.id !== 'string') return
    const session = this.ctx.sessions.get(header.id)
    this.nodes.set(header.id, nodeOf(header, true, this.seedParentOf(header, session)))
    this.children = undefined
  }

  liveSessions() {
    try {
      return this.ctx.sessions.list()
    } catch {
      return []
    }
  }

  get(id) {
    return this.nodes.get(id)
  }

  /** 用户分叉出来的会话（不含子 agent）。 */
  isBranch(id) {
    const node = this.nodes.get(id)
    return node !== undefined && node.parent !== undefined && !node.subagent
  }

  childMap() {
    if (this.children === undefined) {
      const map = new Map()
      for (const node of this.nodes.values()) {
        if (node.parent === undefined) continue
        const list = map.get(node.parent)
        if (list === undefined) map.set(node.parent, [node])
        else list.push(node)
      }
      for (const list of map.values()) list.sort(byCreation)
      this.children = map
    }
    return this.children
  }

  /** 直接的分支（默认不含子 agent 会话）。 */
  childrenOf(id, { includeSubagents = false } = {}) {
    const list = this.childMap().get(id) ?? []
    return includeSubagents ? list : list.filter((node) => !node.subagent)
  }

  /** 从自己一路到根的节点；父会话已删除时停在最后一个能找到的节点。 */
  pathToRoot(id) {
    const path = []
    const seen = new Set()
    let node = this.nodes.get(id)
    while (node !== undefined && !seen.has(node.id)) {
      path.push(node)
      seen.add(node.id)
      node = node.parent === undefined ? undefined : this.nodes.get(node.parent)
    }
    return path
  }

  rootOf(id) {
    return this.pathToRoot(id).at(-1)
  }

  /**
   * 整棵树按深度优先排好。子 agent 会话不显示，但它下面的分支挂到最近的可见祖先上。
   * 编号按创建时间：根是 #0，其余依次 #1、#2……新分支总是拿到最大的号，已有编号不会变。
   */
  treeOf(id) {
    const root = this.rootOf(id)
    if (root === undefined) return { root: undefined, entries: [], hidden: 0 }
    const entries = []
    let hidden = 0
    const visit = (node, depth, parentEntry) => {
      if (node.subagent && node !== root) {
        hidden += 1
        if (parentEntry !== undefined) parentEntry.subagents += 1
        for (const child of this.childrenOf(node.id, { includeSubagents: true })) visit(child, depth, parentEntry)
        return
      }
      const entry = { node, depth, number: 0, parentId: parentEntry?.node.id, subagents: 0 }
      entries.push(entry)
      for (const child of this.childrenOf(node.id, { includeSubagents: true })) visit(child, depth + 1, entry)
    }
    visit(root, 0, undefined)
    const ordered = entries.filter((entry) => entry.node !== root).sort((a, b) => byCreation(a.node, b.node))
    ordered.forEach((entry, index) => {
      entry.number = index + 1
    })
    return { root, entries, hidden }
  }

  /** 两个会话是否在同一棵树里，以及 source 相对 target 的关系。 */
  relation(sourceId, targetId) {
    const source = this.nodes.get(sourceId)
    const target = this.nodes.get(targetId)
    if (source === undefined || target === undefined) return null
    if (source.parent === targetId) return 'child'
    if (target.parent === sourceId) return 'parent'
    const roots = this.rootOf(sourceId)
    return roots !== undefined && roots === this.rootOf(targetId) ? 'other' : null
  }

  /** 记住已知的切点（读日志时顺手拿到的）。 */
  rememberCut(id, cut) {
    if (Number.isSafeInteger(cut) && cut >= 0) this.cuts.set(id, cut)
  }

  /** 会话从父会话继承了多少个事件。 */
  async cutOf(id) {
    const known = this.cuts.get(id)
    if (known !== undefined) return known
    const live = this.ctx.sessions.get(id)
    if (live !== undefined) {
      this.rememberCut(id, live.inheritedEventCount)
      return live.inheritedEventCount
    }
    const node = this.nodes.get(id)
    const view = node === undefined ? undefined : this.cachedValues(node.header)?.[PROJECTION_KEY]
    if (Number.isSafeInteger(view?.cut) && (view.cut > 0 || node.parent === undefined)) {
      this.rememberCut(id, view.cut)
      return view.cut
    }
    const read = await this.ctx.sessionQuery.readSession(id)
    this.rememberCut(id, read.inheritedEventCount)
    return read.inheritedEventCount
  }

  /**
   * 两个会话共享的事件前缀长度：最近公共祖先下方两条路径上所有切点的最小值。
   * 同一个会话返回 Infinity；不在同一棵树里返回 null。
   */
  async commonPrefix(a, b) {
    if (a === b) return { lca: a, prefix: Infinity }
    const pathA = this.pathToRoot(a)
    const pathB = this.pathToRoot(b)
    const indexB = new Map(pathB.map((node, index) => [node.id, index]))
    const lcaIndexA = pathA.findIndex((node) => indexB.has(node.id))
    if (lcaIndexA < 0) return null
    const lca = pathA[lcaIndexA]
    const below = [...pathA.slice(0, lcaIndexA), ...pathB.slice(0, indexB.get(lca.id))]
    let prefix = Infinity
    for (const node of below) prefix = Math.min(prefix, await this.cutOf(node.id))
    return { lca: lca.id, prefix }
  }

  cachedValues(header) {
    try {
      return this.ctx.get('sessionProjectionCache')?.cachedSnapshot(header, SNAPSHOT_KEYS)?.values
    } catch {
      return undefined
    }
  }

  /** 同步读标题和 sessionGit 视图：存活会话读注册表，冷会话读缓存。拿不到就是 undefined。 */
  snapshotOf(id) {
    const node = this.nodes.get(id)
    const live = this.ctx.sessions.get(id)
    let values
    if (live !== undefined) {
      try {
        values = this.ctx.sessionProjections.snapshot(live, SNAPSHOT_KEYS)?.values
      } catch {
        values = undefined
      }
    } else if (node !== undefined) {
      values = this.cachedValues(node.header)
    }
    const title = values?.title
    return {
      id,
      live: live !== undefined,
      title: typeof title === 'string' && title.trim() !== '' ? title.trim() : undefined,
      view: values?.[PROJECTION_KEY] ?? undefined
    }
  }

  /** 和 snapshotOf 一样，但缺视图时读一次日志补上（冷会话、装插件之前就关掉的会话）。 */
  async exactSnapshotOf(id) {
    const snapshot = this.snapshotOf(id)
    if (snapshot.view !== undefined && snapshot.title !== undefined) return snapshot
    try {
      const read = await this.ctx.sessionQuery.readSession(id)
      this.rememberCut(id, read.inheritedEventCount)
      const view = snapshot.view ?? viewOf(foldEvents(read.events, read.inheritedEventCount, read.session))
      let title = snapshot.title
      if (title === undefined) {
        for (const event of read.events) {
          if (event.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title.trim() !== '') title = event.data.title.trim()
        }
      }
      return { ...snapshot, view, title }
    } catch {
      return snapshot
    }
  }

  /** 展示用的标题：有标题用标题，否则用短 id。 */
  label(id, untitled) {
    return this.snapshotOf(id).title ?? `${untitled ?? ''}${untitled ? ' ' : ''}${shortId(id)}`.trim()
  }

  /**
   * 按用户输入找会话：#编号、完整 id、id 前缀（≥4 位，可带 session-）、标题全匹配、标题包含。
   * 先在调用者所在的树里找，找不到再看全部会话（用来提示「不在同一棵树里」）。
   * @returns {{ match?: object, candidates: object[], outside?: object }}
   */
  resolve(query, callerId) {
    const text = String(query ?? '').trim()
    const tree = this.treeOf(callerId)
    const members = tree.entries.filter((entry) => entry.node.id !== callerId)
    if (text === '') return { candidates: members }

    const numbered = /^#(\d+)$/u.exec(text)
    if (numbered !== null) {
      const number = Number(numbered[1])
      const match = number === 0 ? tree.entries.find((entry) => entry.node === tree.root) : tree.entries.find((entry) => entry.number === number && entry.node !== tree.root)
      return match !== undefined && match.node.id !== callerId ? { match, candidates: [match] } : { candidates: [] }
    }

    const bare = bareId(text)
    const exact = members.find((entry) => entry.node.id === text || bareId(entry.node.id) === bare)
    if (exact !== undefined) return { match: exact, candidates: [exact] }
    if (bare.length >= ID_PREFIX_MIN && /^[0-9a-z-]+$/u.test(bare)) {
      const prefixed = members.filter((entry) => bareId(entry.node.id).startsWith(bare))
      if (prefixed.length === 1) return { match: prefixed[0], candidates: prefixed }
      if (prefixed.length > 1) return { candidates: prefixed }
    }

    const lower = text.toLowerCase()
    const titled = members.map((entry) => ({ entry, title: (this.snapshotOf(entry.node.id).title ?? '').toLowerCase() }))
    const same = titled.filter((item) => item.title !== '' && item.title === lower).map((item) => item.entry)
    if (same.length === 1) return { match: same[0], candidates: same }
    const containing = same.length > 1 ? same : titled.filter((item) => item.title.includes(lower)).map((item) => item.entry)
    if (containing.length === 1) return { match: containing[0], candidates: containing }
    if (containing.length > 1) return { candidates: containing }

    // 树外的会话：只用来给出准确的报错
    for (const node of this.nodes.values()) {
      if (node.id === callerId) continue
      if (node.id === text || bareId(node.id) === bare || (bare.length >= ID_PREFIX_MIN && bareId(node.id).startsWith(bare))) return { candidates: [], outside: node }
    }
    return { candidates: [] }
  }
}
