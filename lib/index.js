/**
 * local-free-models-dsh-go — DSH Go 原生插件（dshGo 清单 + 原生面板）。
 *
 * 把 dsh-free-models-suite 的「免费模型」以 DSH Go 手机原生界面的形式呈现：
 *   - 输入框上方状态条（composer.strip）：实测过的模型数 / 测速状态；
 *   - 原生面板（panels）：总览、模型、厂商、额度、测速 五个页签；
 *   - 点按动作：刷新、重置测速台账、对各模型发起测速（走同源的 /plugins/... 路由）。
 *
 * 数据来源（只读，不碰凭据）：
 *   1) `$DSH_HOME/.dsh-free-models-tps.json`（与 host/tps.js 同一份 TPS 台账，本插件直接读文件）；
 *   2) `$DSH_HOME/.dsh-free-models-quota.json`（额度台账，本插件直接读文件）；
 *   3) `$DSH_HOME/data/dsh-opencode-bridge/catalog-cache/v2.json`（模型目录缓存）；
 *   4) 可选兜底：同源 HTTP `/plugins/dsh-free-models-suite/{tps,quota}`（DSH Go 宿主对无 owner
 *      认证的 HTTP 请求返回 401，取不到就静默降级，不抛错、不阻塞面板）。
 *
 * 与网页版的关系：网页版完整设置页（settings.section）仍由 dsh-free-models-suite 提供；
 * 本插件不注册任何宿主路由、不写 profile 配置，可与套件同时安装。
 */

export const name = 'local-free-models-dsh-go'
export const inject = []

const SELF_BASE = '/plugins/dsh-free-models-suite'
const FALLBACK_BASES = ['http://127.0.0.1:3080', 'http://127.0.0.1:36971']
const HTTP_TIMEOUT_MS = 1200
const TABS = ['overview', 'models', 'vendors', 'quota', 'tps']

/** 解析 DSH_HOME（与 host/*.js 同一套规则）。 */
function dshHome() {
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  if (configured.length > 0) return configured
  return null
}

async function homeDir() {
  const [{ join }, osModule] = await Promise.all([import('node:path'), import('node:os')])
  return dshHome() || join(osModule.homedir(), '.dsh')
}

/** 读 TPS 台账：ENOENT 是正常的空台账（ok:true），坏 JSON / 读错误才是 ok:false。 */
async function readTpsLedger() {
  const [{ readFile }, { join }] = await Promise.all([import('node:fs/promises'), import('node:path')])
  const file = join(await homeDir(), '.dsh-free-models-tps.json')
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { file, models: {}, ok: true, missing: true }
    return { file, models: {}, ok: false, error: String(error && error.message ? error.message : error) }
  }
  try {
    const parsed = JSON.parse(raw)
    const okShape = parsed && typeof parsed === 'object' && parsed.models && typeof parsed.models === 'object' && !Array.isArray(parsed.models)
    if (!okShape) return { file, models: {}, ok: false, error: 'models 字段格式不对' }
    return { file, models: parsed.models, ok: true }
  } catch (error) {
    return { file, models: {}, ok: false, error: String(error && error.message ? error.message : error) }
  }
}

/** 读额度台账：ENOENT 是空额度表（ok:true, empty:true），坏 JSON 才是 ok:false。 */
async function readQuotaLedger() {
  const [{ readFile }, { join }] = await Promise.all([import('node:fs/promises'), import('node:path')])
  const file = join(await homeDir(), '.dsh-free-models-quota.json')
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { file, models: [], ok: true, empty: true }
    return { file, models: [], ok: false, error: String(error && error.message ? error.message : error) }
  }
  try {
    const parsed = JSON.parse(raw)
    const table = parsed && typeof parsed === 'object' && parsed.models && typeof parsed.models === 'object' ? parsed.models : {}
    const now = Date.now()
    const models = []
    for (const key of Object.keys(table)) {
      const entry = table[key]
      if (entry === null || typeof entry !== 'object') continue
      const until = entry.until
      const expired = typeof until === 'number' && until > 0 && until < now
      if (expired) continue
      models.push({ id: key, until: until, status: entry.status })
    }
    return { file, models, ok: true }
  } catch (error) {
    return { file, models: [], ok: false, error: String(error && error.message ? error.message : error) }
  }
}

/** 读模型目录缓存（bridge 的 catalog-cache）：只取 registry 的键名与厂商。 */
async function readCatalog() {
  const [{ readFile }, { join }] = await Promise.all([import('node:fs/promises'), import('node:path')])
  const file = join(await homeDir(), 'data', 'dsh-opencode-bridge', 'catalog-cache', 'v2.json')
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    const registry = parsed && parsed.registry && typeof parsed.registry === 'object' ? parsed.registry : null
    if (!registry) return { ok: false, models: [] }
    const models = Object.keys(registry).map((id) => {
      const entry = registry[id] && typeof registry[id] === 'object' ? registry[id] : {}
      const canonical = typeof entry.canonical_id === 'string' ? entry.canonical_id : ''
      const provider = String(entry.provider || entry.providerId || entry.vendor || entry.owned_by || (canonical.includes('/') ? canonical.split('/')[0] : id.split('/')[0] || ''))
      return { id, provider }
    })
    return { ok: true, models }
  } catch {
    return { ok: false, models: [] }
  }
}

/** 从台账里抽出每个模型的测速摘要。 */
function summarizeModels(models) {
  const out = []
  for (const key of Object.keys(models)) {
    const entry = models[key]
    if (entry === null || typeof entry !== 'object') continue
    out.push({
      ref: key,
      tps: typeof entry.tps === 'number' && isFinite(entry.tps) ? Math.round(entry.tps * 10) / 10 : null,
      outTokens: typeof entry.outTokens === 'number' ? entry.outTokens : null,
      ok: entry.ok === true,
      at: typeof entry.at === 'string' ? entry.at : (typeof entry.at === 'number' ? new Date(entry.at).toISOString() : ''),
    })
  }
  out.sort((a, b) => (b.tps === null ? -1 : b.tps) - (a.tps === null ? -1 : a.tps))
  return out
}

/** 同源 GET：拿不到就返回 null（面板降级显示，不报错）。 */
async function getJson(url, init, signal) {
  try {
    const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS)
    const merged = signal && typeof AbortSignal.any === 'function'
      ? Object.assign({}, init || {}, { signal: AbortSignal.any([signal, timeout]) })
      : Object.assign({}, init || {}, { signal: timeout })
    const res = await fetch(url, merged)
    if (!res || !res.ok) return null
    const body = await res.json()
    return body && typeof body === 'object' ? body : null
  } catch {
    return null
  }
}

/** 先按相对路径（DSH Go 桥会补同源基准）试，失败再按环回兜底。 */
async function getJsonFallback(path, init, signal) {
  const first = await getJson(path, init, signal)
  if (first !== null) return first
  for (const base of FALLBACK_BASES) {
    const got = await getJson(base + path, init, signal)
    if (got !== null) return got
  }
  return null
}

const zh = {
  title: '免费模型',
  tabOverview: '总览',
  tabModels: '模型',
  tabVendors: '厂商',
  tabQuota: '额度',
  tabTps: '测速',
  stripBusy: '测速中…',
  stripIdle: '免费模型',
  stripNone: '免费模型 0',
  ledgerOk: '台账已加载',
  ledgerEmpty: '暂无测速数据',
  ledgerFail: '台账不可读',
  measured: '已测模型',
  fastest: '最快模型',
  slowest: '最慢模型',
  online: '在线状态',
  channels: '候选通道',
  quota: '本地额度',
  quotaLoading: '读取中…',
  quotaOk: '正常',
  quotaEmpty: '无额度记录',
  quotaErr: '读取失败：{msg}',
  resetTps: '重置测速台账',
  resetDone: '已清空测速台账',
  resetFail: '重置失败：{msg}',
  refresh: '刷新',
  refreshed: '已刷新',
  bench: '开始测速',
  benchStarted: '测速任务已启动',
  benchFail: '测速启动失败：{msg}',
  emptyModels: '还没有测速记录，先点「开始测速」',
  emptyVendors: '暂无通道数据',
  emptyQuota: '还没有额度记录',
  emptyTps: '还没有测速记录',
  modelsList: '模型目录',
  vendorsList: '厂商分布',
  quotaList: '额度记录',
  tpsList: '测速记录',
  expired: '已过期',
  noTps: '—',
  unit: 'tok/s',
}

const en = {
  title: 'Free models',
  tabOverview: 'Overview',
  tabModels: 'Models',
  tabVendors: 'Vendors',
  tabQuota: 'Quota',
  tabTps: 'TPS',
  stripBusy: 'Bench…',
  stripIdle: 'Free models',
  stripNone: 'Free models 0',
  ledgerOk: 'Ledger loaded',
  ledgerEmpty: 'No TPS data yet',
  ledgerFail: 'Ledger unreadable',
  measured: 'Measured models',
  fastest: 'Fastest',
  slowest: 'Slowest',
  online: 'Online',
  channels: 'Channels',
  quota: 'Local quota',
  quotaLoading: 'Loading…',
  quotaOk: 'OK',
  quotaEmpty: 'No quota records',
  quotaErr: 'Failed: {msg}',
  resetTps: 'Reset TPS ledger',
  resetDone: 'TPS ledger cleared',
  resetFail: 'Reset failed: {msg}',
  refresh: 'Refresh',
  refreshed: 'Refreshed',
  bench: 'Run bench',
  benchStarted: 'Bench job started',
  benchFail: 'Bench failed: {msg}',
  emptyModels: 'No measurements yet — tap Run bench',
  emptyVendors: 'No channel data',
  emptyQuota: 'No quota records yet',
  emptyTps: 'No measurements yet',
  modelsList: 'Model catalog',
  vendorsList: 'Vendors',
  quotaList: 'Quota records',
  tpsList: 'TPS records',
  expired: 'expired',
  noTps: '—',
  unit: 'tok/s',
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    const t = (locale, key, vars) => {
      const dict = String(locale || '').startsWith('en') ? en : zh
      let s = dict[key] !== undefined ? dict[key] : (zh[key] !== undefined ? zh[key] : key)
      if (vars) for (const k of Object.keys(vars)) s = s.replace('{' + k + '}', String(vars[k]))
      return s
    }

    // 当前选中的页签：页签动作与面板 data 共享
    let currentTab = 'overview'
    // 页签切换后请求 panel.data 重新 emit（由 data() 注册，动作调用）
    let emitNow = () => {}

    /** 面板与状态条共用的即时快照（不缓存过期数据：每次重取，失败降级）。 */
    const snapshot = async (signal) => {
      const [ledger, quotaFile, catalog, tpsRemote, quotaRemote] = await Promise.all([
        readTpsLedger(),
        readQuotaLedger(),
        readCatalog(),
        getJsonFallback(SELF_BASE + '/tps', undefined, signal),
        getJsonFallback(SELF_BASE + '/quota', undefined, signal),
      ])
      const models = summarizeModels(ledger.models)
      // 远端可用时用远端的 job/列表；远端 401 时用本地文件结果兜底（不再显示“读取中…”）
      const tpsBody = tpsRemote || (ledger.ok ? { ok: true, models: models, job: null } : { ok: false, models: [], job: null })
      const quotaBody = quotaRemote || (quotaFile.ok ? { ok: true, models: quotaFile.models, path: quotaFile.file, empty: quotaFile.empty === true } : { ok: false, error: quotaFile.error })
      return { ledger, models, catalog, tpsBody, quotaBody }
    }

    // ── 状态条：已测模型数 + 测速中状态 ────────────────────────────────
    ctx.dshGo.strip('free-models', (scope, emit, caps) => {
      const locale = caps && caps.locale ? caps.locale : ''
      let cancelled = false
      const tick = async () => {
        const snap = await snapshot()
        if (cancelled) return
        const count = snap.models.length
        const job = snap.tpsBody && snap.tpsBody.job ? snap.tpsBody.job : null
        const busy = job && job.running === true
        const text = busy
          ? `${t(locale, 'stripBusy')} ${count}`
          : (count === 0 ? t(locale, 'stripNone') : `${t(locale, 'stripIdle')} ${count}`)
        emit({ text, icon: 'model', tone: busy ? 'warn' : 'info' })
      }
      void tick()
      const timer = setInterval(() => void tick(), 60_000)
      return () => { cancelled = true; clearInterval(timer) }
    })

    // ── 原生面板：五页签 ───────────────────────────────────────────────
    ctx.dshGo.panel('overview', {
      view: (scope, caps) => {
        const locale = caps && caps.locale ? caps.locale : ''
        const tabs = [
          { label: t(locale, 'tabOverview'), value: 'overview' },
          { label: t(locale, 'tabModels'), value: 'models' },
          { label: t(locale, 'tabVendors'), value: 'vendors' },
          { label: t(locale, 'tabQuota'), value: 'quota' },
          { label: t(locale, 'tabTps'), value: 'tps' },
        ]
        return {
          v: 2,
          type: 'stack',
          title: t(locale, 'title'),
          children: [
            { type: 'options', id: 'tab', options: tabs, selected: { $: 'data.tab' } },
            { type: 'text', text: { $: 'data.summary' } },
            { type: 'metric', label: t(locale, 'measured'), value: { $: 'data.count' }, caption: { $: 'data.fastest' } },
            { type: 'metric', label: t(locale, 'fastest'), value: { $: 'data.fastestValue' }, tone: 'good' },
            { type: 'metric', label: t(locale, 'slowest'), value: { $: 'data.slowestValue' }, tone: 'warn' },
            { type: 'keyValue', items: [
              [t(locale, 'online'), { $: 'data.online' }],
              [t(locale, 'channels'), { $: 'data.channels' }],
              [t(locale, 'quota'), { $: 'data.quota' }],
            ] },
            { type: 'text', text: { $: 'data.sectionTitle' } },
            { type: 'table', columns: [{ label: t(locale, 'title') }, { label: t(locale, 'unit') }], rows: { $: 'data.rows' } },
            { type: 'callout', text: { $: 'data.hint' }, tone: 'info' },
            { type: 'actions', items: [
              { label: t(locale, 'refresh'), action: 'refresh', icon: 'refresh' },
              { label: t(locale, 'bench'), action: 'bench', icon: 'play', style: 'primary' },
            ] },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const locale = caps && caps.locale ? caps.locale : ''
        let cancelled = false
        emitNow = () => void push()
        const push = async () => {
          const snap = await snapshot()
          if (cancelled) return
          const models = snap.models
          const count = models.length
          const fastest = models[0] || null
          const slowest = models.length > 0 ? models[models.length - 1] : null
          const job = snap.tpsBody && snap.tpsBody.job ? snap.tpsBody.job : null
          const busy = job && job.running === true
          const quota = snap.quotaBody
          const quotaModels = Array.isArray(quota && quota.models) ? quota.models : []
          const quotaText = quota === null || quota === undefined
            ? t(locale, 'quotaLoading')
            : (quota.ok === false
              ? t(locale, 'quotaErr', { msg: quota.error || '' })
              : (quotaModels.length === 0 ? t(locale, 'quotaEmpty') : t(locale, 'quotaOk')))
          const fVal = fastest && fastest.tps !== null ? fastest.tps + ' ' + t(locale, 'unit') : t(locale, 'noTps')
          const sVal = slowest && slowest.tps !== null ? slowest.tps + ' ' + t(locale, 'unit') : t(locale, 'noTps')
          const channels = Array.isArray(snap.tpsBody && snap.tpsBody.models)
            ? String(snap.tpsBody.models.length)
            : '—'
          // 每个 tab 的输出
          let sectionTitle = ''
          let rows = []
          let hint = t(locale, 'refreshed')
          if (currentTab === 'models') {
            sectionTitle = t(locale, 'modelsList')
            rows = snap.catalog.models.slice(0, 20).map((m) => [m.id, m.provider || '—'])
            if (rows.length === 0) { rows = [[t(locale, 'emptyVendors'), '—']]; hint = t(locale, 'emptyVendors') }
          } else if (currentTab === 'vendors') {
            sectionTitle = t(locale, 'vendorsList')
            const byProvider = new Map()
            for (const m of snap.catalog.models) byProvider.set(m.provider || '—', (byProvider.get(m.provider || '—') || 0) + 1)
            rows = [...byProvider.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([p, n]) => [p, String(n)])
            if (rows.length === 0) { rows = [[t(locale, 'emptyVendors'), '—']]; hint = t(locale, 'emptyVendors') }
          } else if (currentTab === 'quota') {
            sectionTitle = t(locale, 'quotaList')
            rows = quotaModels.slice(0, 20).map((q) => {
              const until = q && q.until ? new Date(q.until).toLocaleString() : '—'
              return [String(q && q.id ? q.id : ''), String(q && q.status ? q.status : '—') + (q && q.until ? ' · ' + until : '')]
            })
            if (rows.length === 0) { rows = [[t(locale, 'emptyQuota'), '—']]; hint = t(locale, 'emptyQuota') }
          } else if (currentTab === 'tps') {
            sectionTitle = t(locale, 'tpsList')
            rows = models.slice(0, 20).map((m) => [m.ref || '—', m.tps !== null ? m.tps + ' ' + t(locale, 'unit') : t(locale, 'noTps')])
            if (rows.length === 0) { rows = [[t(locale, 'emptyTps'), '—']]; hint = t(locale, 'emptyModels') }
          }
          emit({
            tab: currentTab,
            summary: snap.ledger.ok ? (count === 0 ? t(locale, 'ledgerEmpty') : t(locale, 'ledgerOk')) : t(locale, 'ledgerFail'),
            count: count === 0 ? '—' : String(count),
            fastest: fastest ? fastest.ref : '—',
            fastestValue: fVal,
            slowestValue: sVal,
            online: busy ? t(locale, 'stripBusy') : (count === 0 ? '—' : String(count)),
            channels,
            quota: quotaText,
            sectionTitle,
            rows,
            hint,
          })
        }
        void push()
        const timer = setInterval(() => void push(), 30_000)
        return () => { cancelled = true; clearInterval(timer) }
      },
      actions: {
        tab: (scope, event) => {
          const value = event && event.value && typeof event.value === 'object' ? event.value.value : (event && event.value)
          if (typeof value === 'string' && TABS.includes(value)) {
            currentTab = value
            emitNow()
          }
          return { refresh: true }
        },
        refresh: async (scope, event) => {
          const locale = event && event.locale ? event.locale : ''
          const snap = await snapshot()
          const count = snap.models.length
          return { toast: `${t(locale, 'refreshed')} · ${count}`, refresh: true }
        },
        bench: async (scope, event) => {
          const locale = event && event.locale ? event.locale : ''
          try {
            const res = await fetch(SELF_BASE + '/tps/bench', { method: 'POST' })
            if (res && res.ok) return { toast: t(locale, 'benchStarted'), refresh: true }
            return { toast: t(locale, 'benchFail', { msg: String(res ? res.status : '') }) }
          } catch (error) {
            return { toast: t(locale, 'benchFail', { msg: String(error && error.message ? error.message : error) }) }
          }
        },
        'tps-reset': async (scope, event) => {
          const locale = event && event.locale ? event.locale : ''
          try {
            const res = await fetch(SELF_BASE + '/tps/reset', { method: 'POST' })
            if (res && res.ok) return { toast: t(locale, 'resetDone'), refresh: true }
            return { toast: t(locale, 'resetFail', { msg: String(res ? res.status : '') }) }
          } catch (error) {
            return { toast: t(locale, 'resetFail', { msg: String(error && error.message ? error.message : error) }) }
          }
        },
      },
    })
  })
}
