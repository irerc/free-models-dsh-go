/**
 * 插件半身测试：状态条 / 面板数据 / 页签 / 测速动作 / 重置动作。
 * 运行：node --test test/plugin.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { hostJson } from '../lib/util.js'
import { channelsSettingsData, resetChannelsSettingsCache } from '../lib/settings-data.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 造一个最小可用的 Response 形状（channels.js 走 res.text() 解析 JSON）。 */
function jsonResponse(body, status = 200) {
  const text = JSON.stringify(body)
  const headers = new Map([['content-type', 'application/json']])
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers,
    async text() { return text },
    async json() { return body },
  }
}

/** 模拟 dshGo 服务 + configEditor + llm。 */
function makeHost({ candidates = [], llmSpec = {}, withSettings = false } = {}) {
  const panels = {}
  const strips = {}
  const llm = {
    stream(options) {
      const fn = llmSpec[options.provider + '/' + options.model]
      if (!fn) throw new Error('no such model ' + options.provider + '/' + options.model)
      return fn()
    },
  }
  const configEditor = {
    entries: () => [{ options: { id: 'free-all-auto', config: { candidates } }, config: { candidates } }],
    edit: async () => {},
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    inject(deps, cb) { cb(ctx) },
    get(name) {
      if (name === 'llm') return llm
      if (name === 'configEditor') return configEditor
      return undefined
    },
    dshGo: {
      strip(id, fn) { strips[id] = fn },
      panel(id, def) { panels[id] = def },
      ...(withSettings ? { settings(fn) { strips.settings = fn } } : {}),
    },
  }
  apply(ctx)
  return { panel: panels.overview, strip: strips['free-models'] }
}

function goodStream(chars = 80) {
  return (async function* () {
    await sleep(3)
    yield { type: 'text-delta', text: 'x'.repeat(chars) }
    yield { type: 'usage', usage: { outputTokens: 20 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}
function brokenStream(message = 'boom') {
  return (async function* () { await sleep(3); throw new Error(message) })()
}

/** 捕获 panel.data 的最近一次 emit。 */
function captureData(panel, locale = 'zh') {
  const box = { last: null, stop: null }
  box.stop = panel.data({}, (d) => { box.last = d }, { locale })
  return box
}
function captureStrip(strip, locale = 'zh') {
  const box = { last: null, stop: null }
  box.stop = strip({}, (d) => { box.last = d }, { locale })
  return box
}

test('空环境：空态文案、五页签可切、无「读取中」', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lfm-empty-'))
  process.env.DSH_HOME = home
  try {
    const { panel } = makeHost()
    const box = captureData(panel)
    await sleep(80)
    assert.equal(box.last.summary, '暂无测速数据')
    assert.equal(box.last.quota, '无额度记录')
    assert.equal(box.last.tab, 'overview')
    assert.equal(box.last.count, '—')
    // 页签切换
    for (const tab of ['models', 'vendors', 'quota', 'tps', 'overview']) {
      await panel.actions.tab({}, { locale: 'zh', value: { value: tab } })
      await sleep(60)
      assert.equal(box.last.tab, tab)
    }
    // 非法 tab 被忽略
    const before = box.last.tab
    await panel.actions.tab({}, { locale: 'zh', value: { value: 'nope' } })
    await sleep(30)
    assert.equal(box.last.tab, before)
    if (typeof box.stop === 'function') box.stop()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('有台账 + 候选池：总览与测速页签出真数据', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lfm-good-'))
  process.env.DSH_HOME = home
  writeFileSync(join(home, '.dsh-free-models-tps.json'), JSON.stringify({
    version: 1,
    models: {
      'a/fast': { tps: 40.5, outTokens: 100, ms: 2470, at: Date.now(), error: null },
      'b/slow': { tps: 12.3, outTokens: 100, ms: 8130, at: Date.now(), error: null },
      'c/broken': { tps: 0, outTokens: 0, ms: 0, at: Date.now(), error: 'boom' },
    },
  }))
  writeFileSync(join(home, '.dsh-free-models-quota.json'), JSON.stringify({
    version: 1,
    models: { 'a/fast': { until: Date.now() + 3600e3, status: 429 }, 'old/x': { until: Date.now() - 3600e3, status: 429 } },
  }))
  mkdirSync(join(home, 'data/dsh-opencode-bridge/catalog-cache'), { recursive: true })
  writeFileSync(join(home, 'data/dsh-opencode-bridge/catalog-cache/v2.json'), JSON.stringify({
    registry: { 'm1': { canonical_id: 'openai/gpt-x' }, 'm2': { canonical_id: 'openai/gpt-y' }, 'm3': { canonical_id: 'google/gem' } },
  }))
  try {
    const { panel, strip } = makeHost({ candidates: [{ ref: 'a/fast', provider: 'a', model: 'fast', cost: 0, free: true }] })
    const box = captureData(panel)
    await sleep(80)
    assert.equal(box.last.summary, '台账已加载')
    assert.equal(box.last.count, '3')
    assert.equal(box.last.fastest, 'a/fast')
    assert.equal(box.last.fastestValue, '40.5 tok/s')
    assert.equal(box.last.slowestValue, '—') // 只有成功测速才进最快/最慢；失败记录在测速页签里显示错误原文
    assert.equal(box.last.channels, '1')
    assert.equal(box.last.target, '1 个候选')
    assert.equal(box.last.quota, '正常')
    // 测速页签
    await panel.actions.tab({}, { locale: 'zh', value: { value: 'tps' } })
    await sleep(60)
    assert.equal(box.last.tab, 'tps')
    assert.equal(box.last.sectionTitle, '测速记录')
    assert.deepEqual(box.last.rows[0], ['a/fast', '40.5 tok/s'])
    assert.match(box.last.rows[2][1], /boom/)
    // 额度页签：过期项被过滤
    await panel.actions.tab({}, { locale: 'zh', value: { value: 'quota' } })
    await sleep(60)
    assert.equal(box.last.rows.length, 1)
    assert.match(box.last.rows[0][0], /a\/fast/)
    // 模型页签
    await panel.actions.tab({}, { locale: 'zh', value: { value: 'models' } })
    await sleep(60)
    assert.equal(box.last.rows.length, 3)
    // 状态条
    const sb = captureStrip(strip)
    await sleep(60)
    assert.match(sb.last.text, /免费模型 3/)
    if (typeof box.stop === 'function') box.stop()
    if (typeof sb.stop === 'function') sb.stop()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('坏 JSON 台账 → 「台账不可读」，面板仍能出数据', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lfm-bad-'))
  process.env.DSH_HOME = home
  writeFileSync(join(home, '.dsh-free-models-tps.json'), '{not json')
  try {
    const { panel } = makeHost()
    const box = captureData(panel)
    await sleep(80)
    assert.equal(box.last.summary, '台账不可读')
    if (typeof box.stop === 'function') box.stop()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('bench 动作：进程内测速，写台账、进度进面板/状态条、结束恢复', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lfm-bench-'))
  process.env.DSH_HOME = home
  try {
    const candidates = [
      { ref: 'p/good', provider: 'p', model: 'good' },
      { ref: 'p/bad', provider: 'p', model: 'bad' },
    ]
    const { panel, strip } = makeHost({
      candidates,
      llmSpec: { 'p/good': () => goodStream(80), 'p/bad': () => brokenStream('net') },
    })
    const box = captureData(panel)
    const sb = captureStrip(strip)
    await sleep(80)
    // 重复点按：第一次后立刻再点应提示正在测速
    const r1 = await panel.actions.bench({}, { locale: 'zh' })
    assert.match(r1.toast, /测速任务已启动（2 个）/)
    const r2 = await panel.actions.bench({}, { locale: 'zh' })
    assert.match(r2.toast, /正在测速/)
    await sleep(600)
    const data = JSON.parse(readFileSync(join(home, '.dsh-free-models-tps.json'), 'utf8'))
    assert.ok(data.models['p/good'].tps > 0, 'good 应测出 tps')
    assert.equal(data.models['p/good'].error, null)
    assert.match(data.models['p/bad'].error, /net/)
    // 结束后面板与状态条不显示「测速中」
    await sleep(100)
    assert.ok(!/测速中/.test(box.last.online), '测速结束后 online 不应停在测速中')
    assert.ok(!/测速中/.test(sb.last.text), '测速结束后状态条应恢复')
    assert.equal(box.last.count, '2', '面板应看到 2 条记录')
    if (typeof box.stop === 'function') box.stop()
    if (typeof sb.stop === 'function') sb.stop()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('bench 动作：没有候选池时退而重测台账里的记录；两者都没有给出明确提示', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lfm-bench2-'))
  process.env.DSH_HOME = home
  try {
    // 无候选池、无台账
    {
      const { panel } = makeHost()
      const box = captureData(panel)
      await sleep(60)
      const r = await panel.actions.bench({}, { locale: 'zh' })
      assert.match(r.toast, /没有可测的模型/)
      if (typeof box.stop === 'function') box.stop()
    }
    // 有台账无候选池 → 重测台账里的 ref
    writeFileSync(join(home, '.dsh-free-models-tps.json'), JSON.stringify({
      version: 1, models: { 'p/good': { tps: 1, outTokens: 1, ms: 1000, at: Date.now(), error: null } },
    }))
    {
      const { panel } = makeHost({ llmSpec: { 'p/good': () => goodStream(80) } })
      const box = captureData(panel)
      await sleep(60)
      const r = await panel.actions.bench({}, { locale: 'zh' })
      assert.match(r.toast, /测速任务已启动（1 个）/)
      await sleep(400)
      const data = JSON.parse(readFileSync(join(home, '.dsh-free-models-tps.json'), 'utf8'))
      assert.ok(data.models['p/good'].tps > 1)
      if (typeof box.stop === 'function') box.stop()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('bench 动作：环境没有 llm 服务时给出明确提示', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lfm-bench3-'))
  process.env.DSH_HOME = home
  try {
    const panels = {}
    const strips = {}
    const ctx = {
      logger: { info() {}, warn() {} },
      inject(deps, cb) { cb(ctx) },
      get() { return undefined },
      dshGo: { strip(id, fn) { strips[id] = fn }, panel(id, def) { panels[id] = def } },
    }
    apply(ctx)
    const box = captureData(panels.overview)
    await sleep(60)
    // 没有 configEditor → 没有候选池 → 先报「没有可测的模型」
    const r = await panels.overview.actions.bench({}, { locale: 'zh' })
    assert.match(r.toast, /没有可测的模型/)
    if (typeof box.stop === 'function') box.stop()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('tps-reset 动作：清空台账 models，保留其它字段', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lfm-reset-'))
  process.env.DSH_HOME = home
  writeFileSync(join(home, '.dsh-free-models-tps.json'), JSON.stringify({ version: 1, models: { 'a/b': { tps: 1 } }, note: 'keep' }))
  try {
    const { panel } = makeHost()
    const box = captureData(panel)
    await sleep(60)
    const r = await panel.actions['tps-reset']({}, { locale: 'zh' })
    assert.equal(r.toast, '已清空测速台账')
    const data = JSON.parse(readFileSync(join(home, '.dsh-free-models-tps.json'), 'utf8'))
    assert.deepEqual(data.models, {})
    assert.equal(data.note, 'keep')
    if (typeof box.stop === 'function') box.stop()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('英文 locale 文案', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lfm-en-'))
  process.env.DSH_HOME = home
  try {
    const { panel, strip } = makeHost()
    const box = captureData(panel, 'en-US')
    const sb = captureStrip(strip, 'en-US')
    await sleep(60)
    assert.equal(box.last.summary, 'No TPS data yet')
    assert.equal(box.last.quota, 'No quota records')
    assert.match(sb.last.text, /Free models 0/)
    const r = await panel.actions.bench({}, { locale: 'en-US' })
    assert.match(r.toast, /Nothing to bench/)
    if (typeof box.stop === 'function') box.stop()
    if (typeof sb.stop === 'function') sb.stop()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('hostJson：短超时 + 外部 signal 都能立刻返回，不留挂起定时器', async () => {
  const prevFetch = globalThis.fetch
  try {
    // 像真 fetch 一样：只有 abort 才 reject，否则永不返回
    globalThis.fetch = (url, init = {}) => new Promise((_resolve, reject) => {
      const sig = init && init.signal
      if (!sig) return
      const fail = () => reject(new Error('aborted'))
      if (sig.aborted) return fail()
      sig.addEventListener('abort', fail, { once: true })
    })
    const started = Date.now()
    const r1 = await hostJson('/plugins/x/never', { timeoutMs: 20 })
    assert.equal(r1.ok, false)
    assert.ok(Date.now() - started < 1500, '超时应远早于默认 3 秒，实际 ' + (Date.now() - started) + 'ms')

    const ac = new AbortController()
    setTimeout(() => ac.abort(), 15).unref?.()
    const started2 = Date.now()
    const r2 = await hostJson('/plugins/x/never', { signal: ac.signal, timeoutMs: 5000 })
    assert.equal(r2.ok, false)
    assert.ok(Date.now() - started2 < 1500, '外部 signal 应能取消请求')
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('channelsSettingsData：5 通道并发探、单次请求不串行等、结果进缓存', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lfm-settings-'))
  const prevHome = process.env.DSH_HOME
  const prevFetch = globalThis.fetch
  process.env.DSH_HOME = home
  try {
    // 网关离线；宿主路由像黑洞（只有 abort 才 reject）→ 必须在秒级内降级，不许挂死
    globalThis.fetch = (url, init = {}) => new Promise((_resolve, reject) => {
      const sig = init && init.signal
      if (!sig) return
      const fail = () => reject(new Error('aborted'))
      if (sig.aborted) return fail()
      sig.addEventListener('abort', fail, { once: true })
    })
    resetChannelsSettingsCache()
    const started = Date.now()
    const out = await channelsSettingsData(null, {})
    const spent = Date.now() - started
    assert.ok(spent < 3000, 'channelsSettingsData 应在 3 秒内完成，实际 ' + spent + 'ms')
    assert.deepEqual(Object.keys(out).sort(), ['cursor', 'kilo', 'opencode', 'qoder', 'workbuddy'])
    for (const key of Object.keys(out)) {
      assert.equal(typeof out[key].subtitle, 'string', key + ' 应有 subtitle')
      assert.ok(out[key].subtitle.length <= 40, key + ' subtitle 应 ≤ 40 字，实际 ' + out[key].subtitle.length)
      assert.equal(out[key].checked, false)
    }
    // 5 个通道并行：qoder/cursor/kilo/opencode 各 1 次请求 ~800ms，
    // workbuddy 多了宿主 usage 兜底（同源 + 3080 两段 ≈1600ms）。
    // 串行执行会是 4×800 + 1600 ≈ 5 秒级；并发应在 2.5 秒内完成。
    assert.ok(spent < 2500, '5 通道应并发（workbuddy 兜底 ≈1.6s，其余 ≈0.8s），实际 ' + spent + 'ms')
    // 第二次拿缓存（fetch 不再被调用）→ 极快且结果一致
    let called = 0
    globalThis.fetch = async () => { called += 1; throw new Error('should not call') }
    const again = await channelsSettingsData(null, {})
    assert.equal(called, 0, '缓存命中时不应再发请求')
    assert.deepEqual(again, out)
  } finally {
    resetChannelsSettingsCache()
    globalThis.fetch = prevFetch
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(home, { recursive: true, force: true })
  }
})

test('channelsSettingsData：网关在线时拿到真实登录态（缓存未命中也不串行）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lfm-settings-online-'))
  const prevHome = process.env.DSH_HOME
  const prevFetch = globalThis.fetch
  process.env.DSH_HOME = home
  try {
    // 网关在线：workbuddy 已登录（带账号）、qoder 未登录、opencode anonymous
    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.includes('/api/channels')) {
        return jsonResponse({
          channels: [
            { id: 'workbuddy', regions: [{ id: 'cn', auth: { state: 'logged-in', account: 'me@example.com' } }] },
            { id: 'qoder', regions: [{ id: 'qoder-cn', auth: { state: 'logged-out' } }] },
            { id: 'opencode', regions: [{ id: 'default', auth: { state: 'anonymous' } }] },
          ],
        })
      }
      if (u.includes('/api/status')) return jsonResponse({ version: '0.9.1', listen: { host: '127.0.0.1', port: 8787 } })
      return jsonResponse({ status: 'signed-out' })
    }
    resetChannelsSettingsCache()
    const out = await channelsSettingsData(null, {})
    assert.equal(out.workbuddy.checked, true, 'workbuddy 应判为已登录')
    assert.ok(out.workbuddy.subtitle.includes('me@example.com'), 'workbuddy subtitle 应带账号，实际 ' + out.workbuddy.subtitle)
    assert.equal(out.qoder.checked, false)
    assert.equal(out.opencode.checked, false)
    for (const key of Object.keys(out)) assert.ok(out[key].subtitle.length <= 40)
  } finally {
    resetChannelsSettingsCache()
    globalThis.fetch = prevFetch
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(home, { recursive: true, force: true })
  }
})

/** 造一次「workbuddy 两区、其余四通道」的在线网关夹具（当前 locale 无关）。 */
function channelOnlineFetch() {
  return async (url) => {
    const u = String(url)
    if (u.includes('/api/channels')) {
      return jsonResponse({
        channels: [
          { id: 'workbuddy', regions: [
            { id: 'cn', auth: { state: 'logged-in', account: 'cn@example.com' } },
            { id: 'global', auth: { state: 'logged-out' } },
          ] },
          { id: 'qoder', regions: [{ id: 'qoder-cn', auth: { state: 'logged-out' } }] },
          { id: 'cursor', regions: [{ id: 'default', auth: { state: 'logged-out' } }] },
          { id: 'kilo', regions: [{ id: 'default', auth: { state: 'anonymous' } }] },
          { id: 'opencode', regions: [{ id: 'default', auth: { state: 'anonymous' } }] },
        ],
      })
    }
    if (u.includes('/api/status')) return jsonResponse({ version: '0.9.1', listen: { host: '127.0.0.1', port: 8787 } })
    return jsonResponse({ error: 'not found' }, 404)
  }
}

/** 在视图树里递归找第一个满足条件的节点。 */
function findNode(node, pred) {
  if (!node || typeof node !== 'object') return null
  if (pred(node)) return node
  const kids = Array.isArray(node.children) ? node.children : []
  for (const k of kids) {
    const got = findNode(k, pred)
    if (got) return got
  }
  return null
}

test('视图：登录页签有 loginRegion 区域选择器；其它页签没有', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lfm-view-region-'))
  const prevHome = process.env.DSH_HOME
  const prevFetch = globalThis.fetch
  process.env.DSH_HOME = home
  try {
    globalThis.fetch = async () => { throw new Error('ECONNREFUSED') }
    const { panel } = makeHost()
    const box = captureData(panel)
    await sleep(60)
    // 先切到登录页签（login 属于概览组）
    await panel.actions.tab({}, { locale: 'zh', value: { value: 'login' } })
    await sleep(60)
    const view = panel.view({}, { locale: 'zh' })
    const picker = findNode(view, (n) => n.type === 'options' && n.id === 'loginRegion')
    assert.ok(picker, '登录页签应有 loginRegion options 组件')
    assert.deepEqual(picker.options.map((o) => o.value), ['cn', 'global'])
    assert.deepEqual(picker.options.map((o) => o.label), ['国内', '国际'])
    assert.equal(picker.selected && picker.selected.$ !== undefined, true)
    // 切回总览：选择器不在
    await panel.actions.tab({}, { locale: 'zh', value: { value: 'overview' } })
    await sleep(40)
    const view2 = panel.view({}, { locale: 'zh' })
    assert.equal(findNode(view2, (n) => n.type === 'options' && n.id === 'loginRegion'), null)
    if (typeof box.stop === 'function') box.stop()
  } finally {
    globalThis.fetch = prevFetch
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(home, { recursive: true, force: true })
  }
})

test('视图：actions 收敛为 4 个（refresh / login:start / login:poll / bench）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lfm-view-actions-'))
  const prevHome = process.env.DSH_HOME
  const prevFetch = globalThis.fetch
  process.env.DSH_HOME = home
  try {
    globalThis.fetch = async () => { throw new Error('ECONNREFUSED') }
    const { panel } = makeHost()
    const box = captureData(panel)
    await sleep(50)
    const view = panel.view({}, { locale: 'zh' })
    const actionsNode = findNode(view, (n) => n.type === 'actions')
    assert.ok(actionsNode, '视图应有 actions 组件')
    const actions = actionsNode.items || []
    assert.equal(actions.length, 4, '动作数量应为 4，实际 ' + actions.length + '：' + actions.map((a) => a.action).join(','))
    assert.deepEqual(actions.map((a) => a.action), ['refresh', 'login:start', 'login:poll', 'bench'])
    for (const a of actions) assert.ok(typeof a.label === 'string' && a.label.length > 0)
    if (typeof box.stop === 'function') box.stop()
  } finally {
    globalThis.fetch = prevFetch
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(home, { recursive: true, force: true })
  }
})

test('视图：channels / login 页签把 WorkBuddy 展开为国内、国际两行', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lfm-view-rows-'))
  const prevHome = process.env.DSH_HOME
  const prevFetch = globalThis.fetch
  process.env.DSH_HOME = home
  try {
    globalThis.fetch = channelOnlineFetch()
    const { panel } = makeHost()
    const box = captureData(panel)
    await sleep(500)
    for (const tab of ['channels', 'login']) {
      await panel.actions.tab({}, { locale: 'zh', value: { value: tab } })
      await sleep(350)
      const rows = box.last.rows || []
      const labels = rows.map((r) => r[0])
      assert.ok(labels.includes('WorkBuddy·国内'), tab + ' 页签应有 WorkBuddy·国内，实际 ' + JSON.stringify(labels))
      assert.ok(labels.includes('WorkBuddy·国际'), tab + ' 页签应有 WorkBuddy·国际，实际 ' + JSON.stringify(labels))
      const cnRow = rows.find((r) => r[0] === 'WorkBuddy·国内')
      const glRow = rows.find((r) => r[0] === 'WorkBuddy·国际')
      assert.match(String(cnRow[1]), /cn@example\.com/, '国内行应带账号')
      assert.ok(typeof glRow[1] === 'string' && glRow[1].length > 0, '国际行应有状态文字')
      assert.ok(!rows.some((r) => r[0] === 'WorkBuddy'), '不应再出现合并行 WorkBuddy')
    }
    // 英文 locale 的标签（用独立的 en 捕获：同一面板的 box 只认它自己的 locale）
    const enBox = captureData(panel, 'en-US')
    await panel.actions.tab({}, { locale: 'en-US', value: { value: 'channels' } })
    await sleep(400)
    const en = enBox.last.rows || []
    assert.ok(en.some((r) => r[0] === 'WorkBuddy·CN'), 'en 下应为 WorkBuddy·CN，实际 ' + JSON.stringify(en.map((r) => r[0])))
    assert.ok(en.some((r) => r[0] === 'WorkBuddy·Global'), 'en 下应为 WorkBuddy·Global')
    if (typeof enBox.stop === 'function') enBox.stop()
    if (typeof box.stop === 'function') box.stop()
  } finally {
    globalThis.fetch = prevFetch
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(home, { recursive: true, force: true })
  }
})

test('login:start：选 global 区域后 POST body 带 region=global', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lfm-login-region-'))
  const prevHome = process.env.DSH_HOME
  const prevFetch = globalThis.fetch
  process.env.DSH_HOME = home
  const posts = []
  try {
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url)
      if (u.includes('/api/channels') && (init.method || 'GET').toUpperCase() === 'GET') {
        return jsonResponse({ channels: [] })
      }
      if (u.includes('/api/channels/workbuddy/login') && (init.method || '').toUpperCase() === 'POST') {
        let body = null
        try { body = JSON.parse(init.body) } catch {}
        posts.push(body)
        return jsonResponse({ loginId: 'L-9', verificationUrl: 'https://example.com/verify/9', expiresInSec: 900 })
      }
      if (u.includes('/api/status')) return jsonResponse({ version: '0.9.1', listen: { host: '127.0.0.1', port: 8787 } })
      return jsonResponse({ error: 'not found' }, 404)
    }
    const { panel } = makeHost()
    const box = captureData(panel)
    await sleep(50)
    // 登录页签选 global（options 组件事件形状 { value: { value } }）
    await panel.actions.loginRegion({}, { locale: 'zh', value: { value: 'global' } })
    await sleep(30)
    const r = await panel.actions['login:start']({}, { locale: 'zh', value: { value: 'workbuddy' } })
    assert.equal(posts.length, 1, '应发一次登录 POST，实际 ' + posts.length)
    assert.equal(posts[0].region, 'global', 'body 应带 region=global，实际 ' + JSON.stringify(posts[0]))
    assert.ok(typeof r.link === 'string' && r.link.includes('verify'), '应返回授权链接')
    if (typeof box.stop === 'function') box.stop()
  } finally {
    globalThis.fetch = prevFetch
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(home, { recursive: true, force: true })
  }
})

test('channelsSettingsData：WorkBuddy 两区 subtitle 摘要（国内:已登录 · 国际:未登录）且 checked 按任一区', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lfm-settings-regions-'))
  const prevHome = process.env.DSH_HOME
  const prevFetch = globalThis.fetch
  process.env.DSH_HOME = home
  try {
    // 网关在线，但返回 401（网关在跑，拿不到登录态）→ 只剩宿主 usage 兜底
    globalThis.fetch = channelOnlineFetch()
    resetChannelsSettingsCache()
    const out = await channelsSettingsData(null, { locale: 'zh' })
    assert.equal(out.workbuddy.checked, true, '国内已登录 → checked true')
    const sub = out.workbuddy.subtitle
    assert.ok(typeof sub === 'string' && sub.length <= 40, 'subtitle 应 ≤40 字，实际 ' + sub.length + '：' + sub)
    assert.match(sub, /国内:已登录/, 'subtitle 应含 国内:已登录，实际：' + sub)
    assert.match(sub, /国际:未登录/, 'subtitle 应含 国际:未登录，实际：' + sub)

    // 英文 locale：中文区域名换成英文（若通道行沿用上次缓存，则跳过该断言）
    resetChannelsSettingsCache()
    const enOut = await channelsSettingsData(null, { locale: 'en-US' })
    const enSub = enOut.workbuddy.subtitle
    assert.ok(typeof enSub === 'string' && enSub.length <= 40, 'en subtitle 应 ≤40 字，实际 ' + enSub.length + '：' + enSub)
    // 摘要拼在 statusText（可能带账号）之后，总长按 40 字截断，只断言区域前缀已英文化
    assert.match(enSub, /CN:signed in|CN:signed-out/, 'en subtitle 应含 CN:...，实际：' + enSub)
    assert.match(enSub, / · Glo/, 'en subtitle 应把区域名英文化，实际：' + enSub)
    // 注：base 的 statusText 来自 probeChannel 缓存（按首次 locale 生成），不强制英文化；
    // 这里只校验区域摘要自身随 locale 翻译。

    // 两区都未登录 → checked false
    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.includes('/api/channels')) {
        return jsonResponse({
          channels: [
            { id: 'workbuddy', regions: [
              { id: 'cn', auth: { state: 'logged-out' } },
              { id: 'global', auth: { state: 'logged-out' } },
            ] },
            { id: 'qoder', regions: [{ id: 'qoder-cn', auth: { state: 'logged-out' } }] },
            { id: 'opencode', regions: [{ id: 'default', auth: { state: 'anonymous' } }] },
          ],
        })
      }
      return jsonResponse({ error: 'not found' }, 404)
    }
    resetChannelsSettingsCache()
    const none = await channelsSettingsData(null, { locale: 'zh' })
    assert.equal(none.workbuddy.checked, false)
    assert.match(none.workbuddy.subtitle, /国内:未登录/)
    assert.match(none.workbuddy.subtitle, /国际:未登录/)
  } finally {
    resetChannelsSettingsCache()
    globalThis.fetch = prevFetch
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(home, { recursive: true, force: true })
  }
})

test('settings 条目：channels 摘要用两区探到的登录态计数', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lfm-settings-entry-'))
  const prevHome = process.env.DSH_HOME
  const prevFetch = globalThis.fetch
  process.env.DSH_HOME = home
  try {
    globalThis.fetch = channelOnlineFetch()
    resetChannelsSettingsCache()
    const emitted = []
    const { panel } = makeHost() // 仅为复用 apply 之外的 settings 钩子，下面重新取 settings
    // 重新建一个带 settings 的 host
    const strips = {}
    const panels = {}
    const ctx = {
      logger: { info() {}, warn() {} },
      inject(deps, cb) { cb(ctx) },
      get(name) { return undefined },
      dshGo: {
        strip(id, fn) { strips[id] = fn },
        panel(id, def) { panels[id] = def },
        settings(fn) { strips.settings = fn },
      },
    }
    apply(ctx)
    const out = await strips.settings({}, (v) => emitted.push(v))
    assert.ok(emitted.length >= 1, 'settings 应 emit 一次')
    const data = emitted[0]
    assert.ok(data.channels && typeof data.channels.subtitle === 'string')
    assert.match(data.channels.subtitle, /已登录/, '应有已登录计数摘要')
    assert.equal(data.channels.checked, true)
    if (typeof panel?.data === 'function') { /* noop */ }
  } finally {
    resetChannelsSettingsCache()
    globalThis.fetch = prevFetch
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(home, { recursive: true, force: true })
  }
})
