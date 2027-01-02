/**
 * local-free-models-dsh-go — DSH Go 原生插件：把 dsh-free-models-suite 的「免费模型总览」
 * 整套界面与能力移植到 DSH Go 手机 App 的原生界面（Flutter 原生界面不渲染 Cordis 的 settings.section）。
 *
 * 承载点（dshGo 协议）：
 *   - composer.strip：输入框上方状态条（已测模型数 / 测速进度）；
 *   - panels.overview：原生面板，12 个页签：
 *       总览 / 通道 / 路由 / 候选 / 模型 / 厂商 / 额度 / 测速 / 登录 / 签到 / 配置 / 关于
 *       （另含「全部」聚合页）
 *   - settings.items：设置 → 插件 里的 3 个入口（All Auto / 兜底路由 / 通道登录），
 *       点进面板并自动切到对应页签。
 *
 * 数据来源：
 *   1) `$DSH_HOME/.dsh-free-models-tps.json`      TPS 台账（与 host/tps.js 同一份）
 *   2) `$DSH_HOME/.dsh-free-models-quota.json`    额度台账
 *   3) `$DSH_HOME/data/dsh-opencode-bridge/catalog-cache/v2.json`  模型目录缓存
 *   4) `configEditor` 里 `free-all-auto` / `free-fallback` 行的 config（候选池、轮换、路由）
 *   5) 本地网关（默认 127.0.0.1:8787）：通道状态 / 登录 / 退出 / 改 key / 签到，全在 DSH Go 内完成
 *
 * 动作（全部在引擎进程内完成）：
 *   - 开始测速：直接调 `ctx.llm.stream()`（口径同 host/tps.js：100 词、maxTokens 128、
 *     只计 text-delta、usage 可信区间），结果写回同一份 TPS 台账（原子写 + 进程内写锁）；
 *   - 重置测速台账：清空同一份台账的 models；
 *   - 通道登录两步走：`login:start` 生成授权链接（同步返回 `{link}`），`login:poll`
 *     用 pending 轮询到完成（result 里只回 toast/patch）；
 *   - 退出登录 / 签到 / 改 API key / 重新探测 / 页签切换 / 刷新。
 *
 * 已知边界：
 *   - 登录、签到依赖本地网关（`127.0.0.1:8787`）；网关没跑时如实提示「网关未运行」，
 *     不会假装成功，也不把用户引到任何网页；
 *   - 网关没有签到路由：`channelCheckin` 返回 reason 时原样提示，不报成功；
 *   - DSH Go 的「模型通道」（model-channels.json）只认 OpenAI/Anthropic 兼容端点，套件的
 *     provider 是引擎内 provider，不会出现在通道表里。
 */

import { benchOne, clearLedger, runPool, LEDGER_NAME } from './bench.js'
import { dshHome, makeTranslator, getService, hostJson, errText } from './util.js'
import {
  probeChannel,
  startChannelLogin,
  pollChannelLogin,
  logoutChannel,
  setChannelKey,
  channelCheckin,
  gatewayStatus,
  CHANNEL_DEFS,
  REGION_LABELS,
  regionLabelOf,
} from './channels.js'
import { autoSettingsData, routingSettingsData, channelsSettingsData } from './settings-data.js'

export const name = 'local-free-models-dsh-go'
export const inject = []

const SELF_BASE = '/plugins/dsh-free-models-suite'
const FALLBACK_BASES = ['http://127.0.0.1:3080', 'http://127.0.0.1:36971']
const HTTP_TIMEOUT_MS = 1200
const GROUPS = {
  overview: ['overview', 'channels', 'routing', 'candidates'],
  catalog: ['models', 'vendors', 'quota', 'tps'],
  account: ['login', 'checkin'],
  more: ['config', 'about'],
}
const TABS = Object.values(GROUPS).flat()
const GROUP_KEYS = { group: '分组', overview: '概览', catalog: '目录', account: '账号', more: '更多' }
const ALL_AUTO_ROW_ID = 'free-all-auto'
const FALLBACK_ROW_ID = 'free-fallback'
const MAX_ROWS = 20
/** 登录轮询：每 3 秒问一次，总时长不超过 60 秒（同时受 pending.timeoutMs 约束）。 */
const LOGIN_POLL_MS = 3000
const LOGIN_POLL_MAX_MS = 58_000
/** 网关状态缓存的保鲜时间（ms）。 */
const GATEWAY_TTL_MS = 5000

const zh = {
  title: '免费模型',
  tabOverview: '总览', tabChannels: '通道', tabRouting: '路由', tabCandidates: '候选',
  tabModels: '模型', tabVendors: '厂商', tabQuota: '额度', tabTps: '测速',
  tabLogin: '登录', tabCheckin: '签到', tabConfig: '配置', tabAbout: '关于',
  stripBusy: '测速中…', stripIdle: '免费模型', stripNone: '免费模型 0',
  ledgerOk: '台账已加载', ledgerEmpty: '暂无测速数据', ledgerFail: '台账不可读',
  measured: '已测模型', fastest: '最快模型', slowest: '最慢模型',
  online: '在线状态', channels: '候选通道', target: '测速对象', quota: '本地额度',
  quotaLoading: '读取中…', quotaOk: '正常', quotaEmpty: '无额度记录', quotaErr: '读取失败：{msg}',
  sectionModels: '模型目录', sectionVendors: '厂商分布', sectionQuota: '额度记录', sectionTps: '测速记录',
  sectionChannels: '通道状态', sectionRouting: '兜底路由', sectionCandidates: '候选池', sectionConfig: '当前配置', sectionAbout: '关于',
  sectionLogin: '通道登录', sectionCheckin: '通道签到',
  refresh: '刷新', bench: '开始测速', benchStarted: '测速任务已启动（{total} 个）', benchRunning: '正在测速，稍候…',
  benchEmpty: '没有可测的模型：先在对话里发一次消息让 All Auto 建候选池',
  benchNoLlm: '当前环境没有可用的模型服务，无法测速', benchFail: '测速启动失败：{msg}',
  benchDone: '测速完成：成功 {ok} / 失败 {failed}',
  resetTps: '重置测速台账', resetConfirm: '清空全部测速记录？', resetDone: '已清空测速台账', resetFail: '重置失败：{msg}',
  refreshed: '已刷新', hintIdle: '数据来自本机台账，点「刷新」重读', hintEmpty: '还没有测速记录，先点「开始测速」',
  hintChannels: '通道状态来自本机网关与本地凭据文件；网关没跑时只能看本地凭据',
  hintLogin: '在下面选通道点「登录」，浏览器授权后回来点「我已完成授权」',
  hintCheckin: '签到走本机网关；网关没有签到路由时如实提示，不会假装成功',
  hintConfig: '配置在设置 → 插件里改；这里只读显示当前值',
  hintAbout: '本插件只读台账、只写测速台账；与 dsh-free-models-suite 共存',
  emptyModels: '还没有测速记录，先点「开始测速」', emptyVendors: '暂无通道数据', emptyQuota: '还没有额度记录', emptyTps: '还没有测速记录',
  noTps: '—', unit: 'tok/s', notAvailable: '不支持该操作', signedIn: '已登录', signedOut: '未登录', unknown: '未知', anonymous: '公开免费层',
  routeOn: '已启用', routeOff: '未启用', candidates: '候选', rotation: '轮换', proxied: '仅反代',
  autoOn: '开启', autoOff: '关闭', from: '来源', targets: '目标链', maxAttempts: '最多尝试',
  loginBtn: '登录', checkinBtn: '签到', probeBtn: '重新探测',
  candidatesUnit: '个候选',
  noLoginNeeded: '无需登录',
  loginChoose: '通道',
  loginRegionLabel: '登录区域',
  regionCn: '国内',
  regionGlobal: '国际',
  loginOpened: '已生成授权链接，在浏览器打开',
  loginNeedStart: '请先点登录生成链接',
  loginWaiting: '等待授权完成',
  loginTimeout: '还没完成授权',
  loginDone: '已登录：{account}',
  pollDone: '已登录：{label}',
  loginFail: '登录失败：{msg}',
  loginStarted: '已生成授权链接',
  logoutBtn: '退出登录',
  logoutDone: '已退出：{label}',
  logoutFail: '退出失败：{msg}',
  checkinUnsupported: '该通道不支持签到',
  checkinDone: '签到成功：{label}',
  checkinFail: '签到失败：{msg}',
  gatewayUp: '网关运行中 {base}',
  gatewayDown: '网关未运行',
  gatewayHint: '本地网关未运行，启动后即可从这里登录',
  gatewayLabel: '网关状态',
  keyPrompt: 'API key：{key}',
  keyMissing: '该通道还没有配置 API key',
  keySet: '已保存 API key',
  pollBtn: '我已完成授权',
  pollBtnIdle: '检查登录结果',
  ok: '成功', failed: '失败', version: '版本', package: '包名', rows: '条', unitCount: '个',
  help: '说明：通道登录、退出、API key、签到都在本面板里完成；它们依赖本机网关（默认 127.0.0.1:8787），网关没跑时面板会如实提示。测速在引擎进程内完成。',
  groupLabel: '分组', groupOverview: '概览', groupCatalog: '目录', groupAccount: '账号', groupMore: '更多',
}

const en = {
  title: 'Free models',
  tabOverview: 'Overview', tabChannels: 'Channels', tabRouting: 'Routing', tabCandidates: 'Candidates',
  tabModels: 'Models', tabVendors: 'Vendors', tabQuota: 'Quota', tabTps: 'TPS',
  tabLogin: 'Sign in', tabCheckin: 'Check-in', tabConfig: 'Config', tabAbout: 'About',
  stripBusy: 'Bench…', stripIdle: 'Free models', stripNone: 'Free models 0',
  ledgerOk: 'Ledger loaded', ledgerEmpty: 'No TPS data yet', ledgerFail: 'Ledger unreadable',
  measured: 'Measured models', fastest: 'Fastest', slowest: 'Slowest',
  online: 'Online', channels: 'Channels', target: 'Bench target', quota: 'Local quota',
  quotaLoading: 'Loading…', quotaOk: 'OK', quotaEmpty: 'No quota records', quotaErr: 'Failed: {msg}',
  sectionModels: 'Model catalog', sectionVendors: 'Vendors', sectionQuota: 'Quota records', sectionTps: 'TPS records',
  sectionChannels: 'Channel status', sectionRouting: 'Fallback routing', sectionCandidates: 'Candidate pool', sectionConfig: 'Current config', sectionAbout: 'About',
  sectionLogin: 'Channel sign-in', sectionCheckin: 'Channel check-in',
  refresh: 'Refresh', bench: 'Run bench', benchStarted: 'Bench started ({total})', benchRunning: 'Bench running…',
  benchEmpty: 'Nothing to bench: send a message first so All Auto builds its candidate pool',
  benchNoLlm: 'No model service available to bench', benchFail: 'Bench failed: {msg}',
  benchDone: 'Bench done: {ok} ok / {failed} failed',
  resetTps: 'Reset TPS ledger', resetConfirm: 'Clear all measurements?', resetDone: 'TPS ledger cleared', resetFail: 'Reset failed: {msg}',
  refreshed: 'Refreshed', hintIdle: 'Data from local ledgers; tap Refresh to reload', hintEmpty: 'No measurements yet — tap Run bench',
  hintChannels: 'Channel status comes from the local gateway and local credential files; without the gateway only local files are visible',
  hintLogin: 'Pick a channel and tap Sign in, finish in the browser, then tap "I finished signing in"',
  hintCheckin: 'Check-in goes through the local gateway; when the gateway has no check-in route you get an honest message, never a fake success',
  hintConfig: 'Edit config in Settings → Plugins; this view only shows current values',
  hintAbout: 'This plugin only reads ledgers and writes the TPS ledger; it coexists with dsh-free-models-suite',
  emptyModels: 'No measurements yet — tap Run bench', emptyVendors: 'No channel data', emptyQuota: 'No quota records yet', emptyTps: 'No measurements yet',
  noTps: '—', unit: 'tok/s', notAvailable: 'Not supported here', signedIn: 'Signed in', signedOut: 'Signed out', unknown: 'Unknown', anonymous: 'Public free tier',
  routeOn: 'Enabled', routeOff: 'Disabled', candidates: 'Candidates', rotation: 'Rotate', proxied: 'Proxied only',
  autoOn: 'On', autoOff: 'Off', from: 'Sources', targets: 'Targets', maxAttempts: 'Max attempts',
  loginBtn: 'Sign in', checkinBtn: 'Check in', probeBtn: 'Probe again',
  candidatesUnit: 'candidates',
  noLoginNeeded: 'No sign-in needed',
  loginChoose: 'Channel',
  loginRegionLabel: 'Sign-in region',
  regionCn: 'China',
  regionGlobal: 'Global',
  loginOpened: 'Auth link ready — open it in your browser',
  loginNeedStart: 'Tap Sign in first to get a link',
  loginWaiting: 'Waiting for authorization',
  loginTimeout: 'Authorization not finished yet',
  loginDone: 'Signed in: {account}',
  pollDone: 'Signed in: {label}',
  loginFail: 'Sign-in failed: {msg}',
  loginStarted: 'Auth link ready',
  logoutBtn: 'Sign out',
  logoutDone: 'Signed out: {label}',
  logoutFail: 'Sign-out failed: {msg}',
  checkinUnsupported: 'Check-in is not supported for this channel',
  checkinDone: 'Checked in: {label}',
  checkinFail: 'Check-in failed: {msg}',
  gatewayUp: 'Gateway running at {base}',
  gatewayDown: 'Gateway not running',
  gatewayHint: 'The local gateway is not running; start it to sign in from here',
  gatewayLabel: 'Gateway',
  keyPrompt: 'API key: {key}',
  keyMissing: 'No API key set for this channel',
  keySet: 'API key saved',
  pollBtn: 'I finished signing in',
  pollBtnIdle: 'Check sign-in result',
  ok: 'OK', failed: 'failed', version: 'Version', package: 'Package', rows: 'rows', unitCount: 'items',
  help: 'Note: channel sign-in, sign-out, API key and check-in all happen in this panel; they need the local gateway (default 127.0.0.1:8787) and say so honestly when it is not running. TPS bench runs in-process.',
  groupLabel: 'Group', groupOverview: 'Overview', groupCatalog: 'Catalog', groupAccount: 'Account', groupMore: 'More',
}
const t = makeTranslator(zh, en)

// ── 数据读取 ───────────────────────────────────────────────────────────
async function readTpsLedger() {
  const [{ readFile }, { join }] = await Promise.all([import('node:fs/promises'), import('node:path')])
  const file = join(dshHome(), LEDGER_NAME)
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { file, models: {}, ok: true, missing: true }
    return { file, models: {}, ok: false, error: errText(error) }
  }
  try {
    const parsed = JSON.parse(raw)
    const okShape = parsed && typeof parsed === 'object' && parsed.models && typeof parsed.models === 'object' && !Array.isArray(parsed.models)
    if (!okShape) return { file, models: {}, ok: false, error: 'models 字段格式不对' }
    return { file, models: parsed.models, ok: true }
  } catch (error) {
    return { file, models: {}, ok: false, error: errText(error) }
  }
}

async function readQuotaLedger() {
  const [{ readFile }, { join }] = await Promise.all([import('node:fs/promises'), import('node:path')])
  const file = join(dshHome(), '.dsh-free-models-quota.json')
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { file, models: [], ok: true, empty: true }
    return { file, models: [], ok: false, error: errText(error) }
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
      models.push({ id: key, until, status: entry.status })
    }
    return { file, models, ok: true }
  } catch (error) {
    return { file, models: [], ok: false, error: errText(error) }
  }
}

async function readCatalog() {
  const [{ readFile }, { join }] = await Promise.all([import('node:fs/promises'), import('node:path')])
  const file = join(dshHome(), 'data', 'dsh-opencode-bridge', 'catalog-cache', 'v2.json')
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

function rowConfig(editor, id) {
  try {
    const entry = editor.entries().find((row) => row && row.options && row.options.id === id)
    if (!entry) return undefined
    if (typeof entry.config === 'function') return entry.config()
    return entry.config
  } catch {
    return undefined
  }
}

async function readAllAuto(ctx) {
  const editor = getService(ctx, 'configEditor')
  if (!editor || typeof editor.entries !== 'function') return { ok: false, candidates: [], config: null }
  const cfg = rowConfig(editor, ALL_AUTO_ROW_ID)
  const candidates = []
  if (cfg && Array.isArray(cfg.candidates)) {
    for (const item of cfg.candidates) {
      if (!item || typeof item !== 'object') continue
      let ref = typeof item.ref === 'string' && item.ref.includes('/') ? item.ref : ''
      if (ref === '' && typeof item.provider === 'string' && typeof item.model === 'string') ref = item.provider + '/' + item.model
      if (ref === '') continue
      candidates.push({ ref, provider: String(item.provider || ''), model: String(item.model || ''), cost: Number(item.cost) || 0, free: item.free === true })
    }
  }
  return { ok: true, candidates, config: cfg && typeof cfg === 'object' ? cfg : null }
}

async function readFallback(ctx) {
  const editor = getService(ctx, 'configEditor')
  if (!editor || typeof editor.entries !== 'function') return { ok: false, config: null }
  const cfg = rowConfig(editor, FALLBACK_ROW_ID)
  return { ok: true, config: cfg && typeof cfg === 'object' ? cfg : null }
}

function summarizeModels(models) {
  const out = []
  for (const key of Object.keys(models)) {
    const entry = models[key]
    if (entry === null || typeof entry !== 'object') continue
    const failed = typeof entry.error === 'string' && entry.error !== ''
    out.push({
      ref: key,
      tps: !failed && typeof entry.tps === 'number' && isFinite(entry.tps) && entry.tps > 0 ? Math.round(entry.tps * 10) / 10 : null,
      ok: !failed,
      error: failed ? entry.error : '',
      at: typeof entry.at === 'number' ? entry.at : (typeof entry.at === 'string' ? Date.parse(entry.at) : 0),
    })
  }
  out.sort((a, b) => (b.tps === null ? -1 : b.tps) - (a.tps === null ? -1 : a.tps))
  return out
}

async function getJson(url, init, signal) {
  try {
    const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS)
    const merged = signal && typeof AbortSignal.any === 'function'
      ? { ...(init || {}), signal: AbortSignal.any([signal, timeout]) }
      : { ...(init || {}), signal: timeout }
    const res = await fetch(url, merged)
    if (!res || !res.ok) return null
    const body = await res.json()
    return body && typeof body === 'object' ? body : null
  } catch {
    return null
  }
}

async function getJsonFallback(path, init, signal) {
  const first = await getJson(path, init, signal)
  if (first !== null) return first
  for (const base of FALLBACK_BASES) {
    const got = await getJson(base + path, init, signal)
    if (got !== null) return got
  }
  return null
}

const fmtTime = (ms) => (ms > 0 ? new Date(ms).toLocaleString() : '—')
const isBlank = (v) => v === null || v === undefined

/** 非空字符串判定（小工具，避免重复写 typeof 链）。 */
const nonEmpty = (s) => typeof s === 'string' && s !== ''

/**
 * 区域文案（中英双语）：优先用 channels.js 的 regionLabelOf（U1 提供 REGION_LABELS /
 * regionLabelOf 导出）；拿不到时用本地小表兜底，保证 index.js 单独也能跑。
 */
function regionNameOf(region, locale) {
  const en = /^en/i.test(String(locale || ''))
  const id = region === undefined || region === null || region === '' ? 'default' : String(region)
  let name = ''
  try {
    if (typeof regionLabelOf === 'function') {
      const up = regionLabelOf(id, locale)
      if (nonEmpty(up)) name = String(up)
    }
  } catch { /* 落回本地映射 */ }
  if (!nonEmpty(name)) {
    const table = REGION_LABELS && typeof REGION_LABELS === 'object'
      ? REGION_LABELS
      : { cn: { zh: '国内', en: 'CN' }, global: { zh: '国际', en: 'Global' }, 'qoder-cn': { zh: '国内', en: 'Qoder CN' }, qoder: { zh: '国际', en: 'Qoder Global' } }
    const entry = table[id]
    if (entry) name = en ? entry.en : entry.zh
  }
  if (!nonEmpty(name)) name = id
  return name
}

/** 多区域行标签：「WorkBuddy·国内」（无区域名时退回通道名本身）。 */
function toRowLabel(label, regionName) {
  const channel = nonEmpty(label) ? label : ''
  const name = nonEmpty(regionName) ? regionName : ''
  if (channel === '') return name
  if (name === '') return channel
  return channel + '·' + name
}

/** 登录区域选项（固定 cn / global，用本地化文案）。 */
function regionOptionsOf(locale) {
  const en = /^en/i.test(String(locale || ''))
  return [
    { label: en ? 'China' : '国内', value: 'cn' },
    { label: en ? 'Global' : '国际', value: 'global' },
  ]
}

/** 可取消的等待：signal 中断时立刻返回（且不留下悬挂定时器）。 */
function waitMs(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) { resolve(false); return }
    let done = false
    const finish = (ok) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
      resolve(ok)
    }
    const onAbort = () => finish(false)
    const timer = setTimeout(() => finish(true), Math.max(0, ms))
    if (typeof timer.unref === 'function') timer.unref()
    // unref 只作兜底（避免残留定时器挂住进程）；本轮正在等，先 ref 一下让它照常触发。
    if (typeof timer.ref === 'function') timer.ref()
    if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 从 login:poll 的 event 或本轮记录里取通道 key / region：
 * 事件里显式给的 value（字符串或 {key}）优先；否则用最近一次 login:start 记下的通道。
 * 返回 { key, region, def } 或 null。
 */
function pickLoginTarget(event, loginState) {
  const raw = event && event.value && typeof event.value === 'object' ? event.value.value : (event ? event.value : undefined)
  let key = typeof raw === 'string' && raw !== '' ? raw : undefined
  let region = event && event.region ? event.region : undefined
  if (!key) {
    if (loginState && typeof loginState.key === 'string') key = loginState.key
    if (!region && loginState && typeof loginState.region === 'string') region = loginState.region
  }
  if (typeof key !== 'string') return null
  const def = CHANNEL_DEFS.find((c) => c.key === key) || null
  if (!def) return null
  if (!region && Array.isArray(def.regions) && def.regions.length > 0) region = def.regions[0]
  if (!region) region = undefined
  return { key, region, def, loginId: loginState && loginState.key === key ? loginState.loginId : undefined }
}

const TOAST_MAX = 40
/** toast 一律压到 ≤ 40 字（超出截断加省略号）。 */
function shortToast(text) {
  const s = String(text === null || text === undefined ? '' : text)
  if (s.length <= TOAST_MAX) return s
  return s.slice(0, TOAST_MAX - 1) + '…'
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    let currentTab = 'overview'
    let currentGroup = 'overview'
    const groupOfTab = (tab) => {
      for (const g of Object.keys(GROUPS)) if (GROUPS[g].includes(tab)) return g
      return 'overview'
    }
    let emitNow = () => {}
    let pushPanel = () => {}
    let pushStrip = () => {}
    let benchJob = null
    /** 登录流程状态（模块级 Map：key → { key, loginId, region, at, url }）。 */
    const loginStates = new Map()
    /** 最近一次 login:start / login:poll 的目标（供无参数动作复用）。 */
    let lastLogin = null
    /** 登录页签里选的区域（loginRegion options 的值；默认 cn）。 */
    let loginRegion = 'cn'
    /** 通道探测缓存（避免每个页签重探）。 */
    let channelCache = { at: 0, list: [] }
    /** 网关状态缓存（5 秒内复用）。 */
    let gatewayCache = { at: 0, status: null }
    let probing = null
    /** 背压探测：立即发起一次（已有在跑就复用），不等结果，结果回来后自动刷新面板。 */
    const kickProbe = () => {
      if (probing) return probing
      probing = probeAll().catch(() => []).finally(() => { probing = null })
      void probing.then(() => { if (typeof pushPanel === 'function') pushPanel() })
      return probing
    }
    // 进面板时先探一次，避免页签第一次打开是空的
    const startTimer = setTimeout(() => kickProbe(), 0)
    if (typeof startTimer.unref === 'function') startTimer.unref()
    if (typeof ctx.on === 'function') ctx.on('dispose', () => clearTimeout(startTimer))

    const snapshot = async (signal) => {
      const [ledger, quotaFile, catalog, allAuto, fallback, tpsRemote, quotaRemote] = await Promise.all([
        readTpsLedger(),
        readQuotaLedger(),
        readCatalog(),
        readAllAuto(ctx),
        readFallback(ctx),
        getJsonFallback(SELF_BASE + '/tps', undefined, signal),
        getJsonFallback(SELF_BASE + '/quota', undefined, signal),
      ])
      const models = summarizeModels(ledger.models)
      const tpsBody = tpsRemote || (ledger.ok ? { ok: true, models, job: null } : { ok: false, models: [], job: null })
      const quotaBody = quotaRemote || (quotaFile.ok ? { ok: true, models: quotaFile.models, path: quotaFile.file, empty: quotaFile.empty === true } : { ok: false, error: quotaFile.error })
      return { ledger, models, catalog, allAuto, fallback, tpsBody, quotaBody }
    }

    const probeAll = async (signal) => {
      const list = []
      for (const def of CHANNEL_DEFS) {
        try {
          list.push(await probeChannel(def.key, { signal, locale: currentLocale() }))
        } catch (error) {
          list.push({ key: def.key, label: def.label, signedIn: 'unknown', statusText: errText(error), loginHint: '' })
        }
      }
      channelCache = { at: Date.now(), list }
      return list
    }

    /** 面板当前 locale（视图/数据函数里记下，供动作与探测复用）。 */
    let panelLocale = ''
    const currentLocale = () => panelLocale

    const gatewayOf = async (signal) => {
      const now = Date.now()
      if (gatewayCache.status && now - gatewayCache.at < GATEWAY_TTL_MS) return gatewayCache.status
      let status
      try {
        status = await gatewayStatus({ signal })
      } catch (error) {
        status = { up: false, base: '127.0.0.1:8787', error: errText(error) }
      }
      if (!status || typeof status !== 'object') status = { up: false, base: '127.0.0.1:8787' }
      gatewayCache = { at: Date.now(), status }
      return status
    }

    /** 网关状态的一行文字（「网关运行中 127.0.0.1:8787」/「网关未运行」）。 */
    const gatewayText = (status, locale) => {
      if (status && status.up === true) {
        const base = String(status.base || '').replace(/^https?:\/\//i, '')
        return base !== '' ? t(locale, 'gatewayUp', { base }) : t(locale, 'gatewayUp', { base: '127.0.0.1:8787' })
      }
      return t(locale, 'gatewayDown')
    }

    /** 全部通道的状态行 [label, statusText]（保底：探不到就给 unknown 文案）。
     *  WorkBuddy 多区域（def.regions 长度 ≥ 2）时：probe 结果带 regions 数组（长度 ≥ 2）就
     *  展开为每区域一行，label 形如「WorkBuddy·国内」；probe 还没有 regions（旧缓存 / 探测失败）
     *  时仍按区域列表展开，状态回退到顶层 statusText。其它通道保持一行。
     *  通道页签与登录页签共用这份数据。 */
    const channelRows = (locale) => {
      const list = channelCache.list.length > 0 ? channelCache.list : (kickProbe(), channelCache.list)
      const rows = []
      for (const p of list) {
        const key = p.key || ''
        const label = p.label || key
        const topStatus = p.statusText || t(locale, 'unknown')
        const def = CHANNEL_DEFS.find((c) => c.key === key) || null
        const defRegions = def && Array.isArray(def.regions) ? def.regions : []
        const probedRegions = Array.isArray(p.regions) ? p.regions : []
        // 区域展开条件：探测结果给出 ≥2 个区域，或通道定义本身是多区域
        const expand = probedRegions.length >= 2 || (probedRegions.length === 0 && defRegions.length >= 2)
        if (!expand) { rows.push([label, topStatus]); continue }
        const list2 = probedRegions.length > 0 ? probedRegions : defRegions.map((id) => ({ id }))
        for (const r of list2) {
          const id = r && typeof r.id === 'string' && r.id !== '' ? r.id : (r && r.region ? String(r.region) : 'default')
          const regionName = regionNameOf(id, locale || 'zh')
          const rowLabel = toRowLabel(label, regionName)
          const status = r && typeof r.statusText === 'string' && r.statusText !== '' ? r.statusText : topStatus
          rows.push([rowLabel, status])
        }
      }
      return rows
    }

    const jobState = (snap) => {
      if (benchJob && benchJob.running === true) return benchJob
      const remote = snap.tpsBody && snap.tpsBody.job ? snap.tpsBody.job : null
      return remote && remote.running === true ? remote : null
    }

    // ── 状态条 ───────────────────────────────────────────────────────
    ctx.dshGo.strip('free-models', (scope, emit, caps) => {
      const locale = caps && caps.locale ? caps.locale : ''
      let cancelled = false
      const tick = async () => {
        const snap = await snapshot()
        if (cancelled) return
        const count = snap.models.length
        const job = jobState(snap)
        const busy = job !== null
        const progress = busy && typeof job.total === 'number' ? ` ${job.done || 0}/${job.total}` : ''
        const text = busy ? (t(locale, 'stripBusy') + progress) : (count === 0 ? t(locale, 'stripNone') : `${t(locale, 'stripIdle')} ${count}`)
        emit({ text, icon: 'model', tone: busy ? 'warn' : 'info' })
      }
      pushStrip = () => void tick()
      void tick()
      const timer = setInterval(() => void tick(), 60_000)
      if (typeof timer.unref === 'function') timer.unref()
      return () => { cancelled = true; clearInterval(timer) }
    })

    // ── 面板 ─────────────────────────────────────────────────────────
    ctx.dshGo.panel('overview', {
      view: (scope, caps) => {
        const locale = caps && caps.locale ? caps.locale : ''
        panelLocale = locale
        const groups = Object.keys(GROUPS).map((g) => ({ label: t(locale, 'group' + g[0].toUpperCase() + g.slice(1)), value: g }))
        const tabs = (GROUPS[groupOfTab(currentTab)] || GROUPS.overview).map((value) => ({ label: t(locale, 'tab' + value[0].toUpperCase() + value.slice(1)), value }))
        return {
          v: 2,
          type: 'stack',
          title: t(locale, 'title'),
          children: [
            { type: 'options', id: 'group', options: groups, selected: { $: 'data.group' } },
            { type: 'options', id: 'tab', options: tabs, selected: { $: 'data.tab' } },
            // 登录区域选择：只在登录页签展示（选一个且只放一处，避免组件数量膨胀）。
            // 值为 { value } 绑定 data.loginRegion，切换后由 data 侧记下当前选择。
            ...(currentTab === 'login' ? [
              { type: 'options', id: 'loginRegion', options: regionOptionsOf(locale), selected: { $: 'data.loginRegion' } },
            ] : []),
            { type: 'text', text: { $: 'data.summary' } },
            { type: 'metric', label: t(locale, 'measured'), value: { $: 'data.count' }, caption: { $: 'data.fastest' } },
            { type: 'metric', label: t(locale, 'fastest'), value: { $: 'data.fastestValue' }, tone: 'good' },
            { type: 'metric', label: t(locale, 'slowest'), value: { $: 'data.slowestValue' }, tone: 'warn' },
            { type: 'keyValue', items: [
              [t(locale, 'online'), { $: 'data.online' }],
              [t(locale, 'channels'), { $: 'data.channels' }],
              [t(locale, 'target'), { $: 'data.target' }],
              [t(locale, 'quota'), { $: 'data.quota' }],
              [t(locale, 'gatewayLabel'), { $: 'data.gateway' }],
            ] },
            { type: 'text', text: { $: 'data.sectionTitle' } },
            { type: 'table', columns: [{ label: t(locale, 'title') }, { label: t(locale, 'unit') }], rows: { $: 'data.rows' } },
            { type: 'text', text: { $: 'data.loginHint' } },
            { type: 'callout', text: { $: 'data.hint' }, tone: 'info' },
            { type: 'actions', items: [
              { label: t(locale, 'refresh'), action: 'refresh', icon: 'refresh' },
              { label: t(locale, 'loginBtn'), action: 'login:start', icon: 'account' },
              { label: t(locale, 'pollBtn'), action: 'login:poll', icon: 'running' },
              { label: t(locale, 'bench'), action: 'bench', icon: 'play' },
            ] },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const locale = caps && caps.locale ? caps.locale : ''
        panelLocale = locale
        let cancelled = false
        emitNow = () => void push()
        pushPanel = () => void push()
        const push = async () => {
          const [snap, gateway] = await Promise.all([snapshot(), gatewayOf()])
          if (cancelled) return
          const models = snap.models
          const count = models.length
          const fastest = models[0] || null
          const slowest = models.length > 0 ? models[models.length - 1] : null
          const job = jobState(snap)
          const busy = job !== null
          const quota = snap.quotaBody
          const quotaModels = Array.isArray(quota && quota.models) ? quota.models : []
          const quotaText = quota === null || quota === undefined
            ? t(locale, 'quotaLoading')
            : (quota.ok === false ? t(locale, 'quotaErr', { msg: quota.error || '' }) : (quotaModels.length === 0 ? t(locale, 'quotaEmpty') : t(locale, 'quotaOk')))
          const fVal = fastest && fastest.tps !== null ? fastest.tps + ' ' + t(locale, 'unit') : t(locale, 'noTps')
          const sVal = slowest && slowest.tps !== null ? slowest.tps + ' ' + t(locale, 'unit') : t(locale, 'noTps')
          const channels = snap.allAuto.candidates.length
          const target = channels > 0 ? `${channels} ${t(locale, 'candidatesUnit')}` : t(locale, 'noTps')
          const gatewayLine = gatewayText(gateway, locale)
          const gatewayUp = gateway && gateway.up === true
          const active = lastLogin && loginStates.has(lastLogin.key) ? loginStates.get(lastLogin.key) : null
          const pollLabel = active ? t(locale, 'pollBtn') : t(locale, 'pollBtnIdle')
          let sectionTitle = ''
          let rows = []
          let hint = t(locale, 'hintIdle')
          let loginHint = ''

          if (currentTab === 'models') {
            sectionTitle = t(locale, 'sectionModels')
            rows = snap.catalog.models.slice(0, MAX_ROWS).map((m) => [m.id, m.provider || '—'])
            if (rows.length === 0) { rows = [[t(locale, 'emptyVendors'), '—']]; hint = t(locale, 'emptyVendors') }
          } else if (currentTab === 'vendors') {
            sectionTitle = t(locale, 'sectionVendors')
            const byProvider = new Map()
            for (const m of snap.catalog.models) byProvider.set(m.provider || '—', (byProvider.get(m.provider || '—') || 0) + 1)
            rows = [...byProvider.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_ROWS).map(([p, n]) => [p, String(n)])
            if (rows.length === 0) { rows = [[t(locale, 'emptyVendors'), '—']]; hint = t(locale, 'emptyVendors') }
          } else if (currentTab === 'quota') {
            sectionTitle = t(locale, 'sectionQuota')
            rows = quotaModels.slice(0, MAX_ROWS).map((q) => {
              const until = q && q.until ? new Date(q.until).toLocaleString() : '—'
              return [String(q && q.id ? q.id : ''), String(q && q.status ? q.status : '—') + (q && q.until ? ' · ' + until : '')]
            })
            if (rows.length === 0) { rows = [[t(locale, 'emptyQuota'), '—']]; hint = t(locale, 'emptyQuota') }
          } else if (currentTab === 'tps') {
            sectionTitle = t(locale, 'sectionTps')
            rows = models.slice(0, MAX_ROWS).map((m) => [m.ref || '—', m.tps !== null ? m.tps + ' ' + t(locale, 'unit') : (m.error ? m.error.slice(0, 40) : t(locale, 'noTps'))])
            if (rows.length === 0) { rows = [[t(locale, 'emptyTps'), '—']]; hint = t(locale, 'hintEmpty') }
          } else if (currentTab === 'channels') {
            sectionTitle = t(locale, 'sectionChannels')
            rows = channelRows(locale)
            if (rows.length === 0) rows = [[t(locale, 'unknown'), '—']]
            hint = t(locale, 'hintChannels')
          } else if (currentTab === 'routing') {
            sectionTitle = t(locale, 'sectionRouting')
            const cfg = snap.fallback.config
            if (!cfg) { rows = [[t(locale, 'unknown'), '—']]; hint = t(locale, 'hintConfig') }
            else {
              const from = Array.isArray(cfg.from) ? cfg.from : []
              const targets = Array.isArray(cfg.targets) ? cfg.targets : []
              rows = [
                [t(locale, 'routeOn'), cfg.enabled === false ? t(locale, 'autoOff') : t(locale, 'autoOn')],
                [t(locale, 'from'), from.join(' / ') || '—'],
                [t(locale, 'targets'), targets.map((x) => (x && x.provider ? `${x.provider}/${x.model}` : String(x))).join(' → ') || '—'],
                [t(locale, 'maxAttempts'), String(cfg.maxAttempts === undefined ? '—' : cfg.maxAttempts)],
              ]
              hint = t(locale, 'hintConfig')
            }
          } else if (currentTab === 'candidates') {
            sectionTitle = t(locale, 'sectionCandidates')
            rows = snap.allAuto.candidates.slice(0, MAX_ROWS).map((c) => [c.ref, c.free ? 'free' : String(c.cost)])
            if (rows.length === 0) { rows = [[t(locale, 'emptyVendors'), '—']]; hint = t(locale, 'hintConfig') }
            else hint = t(locale, 'hintConfig')
          } else if (currentTab === 'login') {
            sectionTitle = t(locale, 'sectionLogin')
            rows = channelRows(locale)
            if (rows.length === 0) rows = [[t(locale, 'unknown'), '—']]
            rows.push([t(locale, 'gatewayLabel'), gatewayLine])
            hint = t(locale, 'hintLogin')
            loginHint = gatewayUp ? gatewayLine : t(locale, 'gatewayHint')
          } else if (currentTab === 'checkin') {
            sectionTitle = t(locale, 'sectionCheckin')
            const list = channelCache.list.length > 0 ? channelCache.list : (kickProbe(), channelCache.list)
            rows = list.filter((p) => p.canCheckin !== false).map((p) => [p.label || p.key, p.statusText || t(locale, 'unknown')])
            if (rows.length === 0) rows = [[t(locale, 'unknown'), '—']]
            rows.push([t(locale, 'gatewayLabel'), gatewayLine])
            hint = t(locale, 'hintCheckin')
          } else if (currentTab === 'config') {
            sectionTitle = t(locale, 'sectionConfig')
            const cfg = snap.allAuto.config || {}
            rows = [
              [t(locale, 'candidates'), String(snap.allAuto.candidates.length)],
              [t(locale, 'rotation'), cfg.rotate === false ? t(locale, 'autoOff') : t(locale, 'autoOn')],
              [t(locale, 'proxied'), cfg.proxiedOnly === false ? t(locale, 'autoOff') : t(locale, 'autoOn')],
              [t(locale, 'maxAttempts'), String(cfg.maxAttempts === undefined ? '—' : cfg.maxAttempts)],
            ]
            hint = t(locale, 'hintConfig')
          } else if (currentTab === 'about') {
            sectionTitle = t(locale, 'sectionAbout')
            rows = [
              [t(locale, 'package'), 'local-free-models-dsh-go'],
              [t(locale, 'version'), '0.4.0'],
              [t(locale, 'rows'), String(models.length)],
            ]
            hint = t(locale, 'hintAbout')
          } else if (count === 0) {
            hint = t(locale, 'hintEmpty')
          }

          emit({
            tab: currentTab,
            group: currentGroup,
            summary: snap.ledger.ok ? (count === 0 ? t(locale, 'ledgerEmpty') : t(locale, 'ledgerOk')) : t(locale, 'ledgerFail'),
            count: count === 0 ? '—' : String(count),
            fastest: fastest ? fastest.ref : '—',
            fastestValue: fVal,
            slowestValue: sVal,
            online: busy ? `${t(locale, 'stripBusy')} ${job.done || 0}/${job.total || 0}` : (count === 0 ? '—' : String(count)),
            channels: String(channels),
            target,
            quota: quotaText,
            gateway: gatewayLine,
            sectionTitle,
            rows,
            hint,
            loginHint,
            pollLabel,
            loginRegion: loginRegion === '' ? 'cn' : loginRegion,
          })
        }
        void push()
        const timer = setInterval(() => void push(), 30_000)
        if (typeof timer.unref === 'function') timer.unref()
        return () => { cancelled = true; clearInterval(timer) }
      },
      actions: {
        group: (scope, event) => {
          const value = event && event.value && typeof event.value === 'object' ? event.value.value : (event && event.value)
          if (typeof value === 'string' && GROUPS[value]) {
            currentGroup = value
            if (!GROUPS[value].includes(currentTab)) currentTab = GROUPS[value][0]
            emitNow()
          }
          return { refresh: true }
        },
        tab: (scope, event) => {
          const value = event && event.value && typeof event.value === 'object' ? event.value.value : (event && event.value)
          if (typeof value === 'string' && TABS.includes(value)) {
            currentTab = value
            currentGroup = groupOfTab(value)
            emitNow()
          }
          return { refresh: true }
        },
        /** 登录区域选择（options 组件 → event.value 为 { value }）。 */
        loginRegion: (scope, event) => {
          const raw = event && event.value && typeof event.value === 'object' ? event.value.value : (event && event.value)
          const value = typeof raw === 'string' && raw !== '' ? raw : undefined
          if (value === 'cn' || value === 'global') {
            loginRegion = value
            emitNow()
            return { refresh: true }
          }
          return { refresh: false }
        },
        refresh: async (scope, event) => {
          const locale = event && event.locale ? event.locale : panelLocale
          channelCache = { at: 0, list: [] }
          gatewayCache = { at: 0, status: null }
          const snap = await snapshot()
          const job = jobState(snap)
          return { toast: `${t(locale, 'refreshed')} · ${job ? t(locale, 'benchRunning') : snap.models.length}`, refresh: true }
        },
        bench: async (scope, event) => {
          const locale = event && event.locale ? event.locale : panelLocale
          if (benchJob && benchJob.running === true) return { toast: t(locale, 'benchRunning') }
          const snap = await snapshot()
          let refs = snap.allAuto.candidates.map((c) => c.ref)
          if (refs.length === 0) refs = Object.keys(snap.ledger.models || {})
          if (refs.length === 0) return { toast: t(locale, 'benchEmpty') }
          const llm = getService(ctx, 'llm')
          if (!llm || typeof llm.stream !== 'function') return { toast: t(locale, 'benchNoLlm') }
          const file = (await import('node:path')).join(dshHome(), LEDGER_NAME)
          const job = { running: true, total: refs.length, done: 0, failed: 0, startedAt: Date.now(), finishedAt: 0, current: refs[0] ?? null }
          benchJob = job
          void (async () => {
            try {
              const result = await runPool(refs, {
                llm, file, logger: ctx.logger, concurrency: 3,
                onProgress: (done, total, ref, ok) => {
                  job.done = done
                  job.current = ref
                  if (!ok) job.failed += 1
                  job.total = total
                  pushPanel()
                  pushStrip()
                },
              })
              job.failed = result.failed
              if (typeof ctx.logger?.info === 'function') ctx.logger.info(`local-free-models-dsh-go: 测速完成 ${result.done - result.failed}/${result.total}`)
            } catch (error) {
              if (typeof ctx.logger?.warn === 'function') ctx.logger.warn('local-free-models-dsh-go: 测速任务异常结束', error)
            } finally {
              job.running = false
              job.finishedAt = Date.now()
              job.current = null
              pushPanel()
              pushStrip()
            }
          })()
          pushPanel()
          pushStrip()
          return { toast: t(locale, 'benchStarted', { total: refs.length }), refresh: true }
        },
        'tps-reset': async (scope, event) => {
          const locale = event && event.locale ? event.locale : panelLocale
          try {
            const file = (await import('node:path')).join(dshHome(), LEDGER_NAME)
            await clearLedger(file)
            return { toast: t(locale, 'resetDone'), refresh: true }
          } catch (error) {
            return { toast: t(locale, 'resetFail', { msg: errText(error) }) }
          }
        },
        /** 重新探测全部通道（含网关状态），并刷新面板。 */
        probe: async (scope, event) => {
          const locale = event && event.locale ? event.locale : panelLocale
          const list = await probeAll()
          gatewayCache = { at: 0, status: null }
          return { toast: `${t(locale, 'refreshed')} · ${list.length}`, refresh: true }
        },
        /**
         * 登录第一步：生成授权链接。
         * 同步返回 { link, toast }（用户点按后浏览器打开），并把 loginId 记在模块状态里，
         * 等用户在面板点「我已完成授权」（login:poll）再轮询。
         */
        'login:start': async (scope, event) => {
          const locale = event && event.locale ? event.locale : panelLocale
          const payload = event && event.value && typeof event.value === 'object' ? event.value : (event ? { value: event.value } : {})
          const raw = payload && typeof payload.value === 'string' ? payload.value : undefined
          const key = nonEmpty(raw) ? raw : (lastLogin && lastLogin.key ? lastLogin.key : undefined)
          if (typeof key !== 'string') return { toast: t(locale, 'unknown') }
          const def = CHANNEL_DEFS.find((c) => c.key === key)
          if (!def) return { toast: t(locale, 'unknown') }
          // 区域优先级：事件里显式给的 region / loginRegion > 登录页签里选的区域 > 通道默认第一个区域。
          // options 组件的选择值在 event.value.value 里（不是通道 key 时，也接受读作区域）；
          // 未选过则取 loginRegion 状态（默认 cn）。
          const keyLike = typeof raw === 'string' && CHANNEL_DEFS.some((c) => c.key === raw || c.gateway === raw)
          const valueAsRegion = typeof raw === 'string' && raw !== '' && !keyLike && raw !== key ? raw : undefined
          const explicit = payload && typeof payload.region === 'string' && payload.region !== '' ? payload.region
            : (payload && typeof payload.loginRegion === 'string' && payload.loginRegion !== '' ? payload.loginRegion : valueAsRegion)
          const defRegions = Array.isArray(def.regions) ? def.regions : []
          const picked = explicit || (nonEmpty(loginRegion) && defRegions.includes(loginRegion) ? loginRegion : undefined)
          const region = picked || defRegions[0] || undefined
          if (def.authKind === 'none' || def.loginKind === 'none') return { toast: t(locale, 'noLoginNeeded') }
          if (def.authKind === 'apikey' || def.loginKind === 'apikey') return { toast: t(locale, 'keyMissing') }
          let res
          try {
            res = await startChannelLogin(key, { region })
          } catch (error) {
            return { toast: shortToast(t(locale, 'loginFail', { msg: errText(error) })) }
          }
          if (!res || !res.loginId || !res.verificationUrl) {
            const msg = !res ? t(locale, 'gatewayDown') : (res.error || t(locale, 'gatewayDown'))
            return { toast: shortToast(t(locale, 'loginFail', { msg })) }
          }
          const state = { key, loginId: String(res.loginId), region: res.region || region, at: Date.now(), url: String(res.verificationUrl) }
          loginStates.set(key, state)
          lastLogin = { key, region: state.region }
          return { link: String(res.verificationUrl), toast: shortToast(t(locale, 'loginOpened')) }
        },
        /**
         * 登录第二步：用户点「我已完成授权」→ 用 pending 轮询 pollChannelLogin，
         * 每 3 秒一次，总时长不超过 60 秒。延后结果里只有 toast / patch。
         */
        'login:poll': (scope, event) => {
          const locale = event && event.locale ? event.locale : panelLocale
          const target = pickLoginTarget(event, lastLogin)
          if (!target) return { toast: t(locale, 'loginNeedStart') }
          const state = loginStates.get(target.key)
          const loginId = state && state.loginId ? state.loginId : (target.loginId || '')
          if (!state || !loginId) return { toast: t(locale, 'loginNeedStart') }
          lastLogin = { key: target.key, region: state.region || target.region }
          const region = state.region || target.region
          const key = target.key
          const label = target.def.label || key
          return {
            pending: { label: t(locale, 'loginWaiting'), timeoutMs: 60_000 },
            result: async (signal) => {
              if (signal && signal.aborted) return { toast: shortToast(t(locale, 'loginTimeout')) }
              const started = Date.now()
              let account = ''
              let lastErr = ''
              let finished = false
              while (!finished) {
                if (signal && signal.aborted) break
                if (Date.now() - started > LOGIN_POLL_MAX_MS) break
                let res = null
                try {
                  res = await pollChannelLogin(key, loginId, { region, signal })
                } catch (error) {
                  lastErr = errText(error)
                }
                if (signal && signal.aborted) break
                if (res && res.done === true) {
                  finished = true
                  account = typeof res.account === 'string' ? res.account : ''
                  break
                }
                if (res && res.error) lastErr = String(res.error)
                const left = LOGIN_POLL_MAX_MS - (Date.now() - started)
                if (left <= 0) break
                const waited = await waitMs(Math.min(LOGIN_POLL_MS, left), signal)
                if (!waited) break
              }
              if (signal && signal.aborted) return { toast: shortToast(t(locale, 'loginTimeout')) }
              if (finished) {
                loginStates.delete(key)
                channelCache = { at: 0, list: [] }
                const toast = shortToast(account ? t(locale, 'loginDone', { account }) : t(locale, 'pollDone', { label }))
                return { toast, patch: { pollLabel: t(locale, 'pollBtnIdle'), loginHint: '' }, type: 'refresh', id: 'overview' }
              }
              const msg = lastErr || t(locale, 'loginTimeout')
              return { toast: shortToast(t(locale, 'loginFail', { msg })), patch: { pollLabel: t(locale, 'pollBtn') }, type: 'refresh', id: 'overview' }
            },
          }
        },
        /** 退出登录（走网关）。 */
        logout: async (scope, event) => {
          const locale = event && event.locale ? event.locale : panelLocale
          const raw = event && event.value && typeof event.value === 'object' ? event.value.value : (event ? event.value : undefined)
          const key = typeof raw === 'string' && raw !== '' ? raw : (lastLogin && lastLogin.key ? lastLogin.key : undefined)
          if (typeof key !== 'string') return { toast: t(locale, 'unknown') }
          const def = CHANNEL_DEFS.find((c) => c.key === key)
          if (!def) return { toast: t(locale, 'unknown') }
          const region = event && event.region ? event.region : (Array.isArray(def.regions) && def.regions[0]) || undefined
          let res
          try {
            res = await logoutChannel(key, { region })
          } catch (error) {
            return { toast: shortToast(t(locale, 'logoutFail', { msg: errText(error) })) }
          }
          if (res && res.ok === true) {
            loginStates.delete(key)
            channelCache = { at: 0, list: [] }
            return { toast: shortToast(t(locale, 'logoutDone', { label: def.label || key })), type: 'refresh', id: 'overview' }
          }
          const msg = res && res.error ? String(res.error) : t(locale, 'gatewayDown')
          return { toast: shortToast(t(locale, 'logoutFail', { msg })), type: 'refresh', id: 'overview' }
        },
        /** 写 API key（kilo 等用 key 的通道）。value 可以是字符串或 { key, keyValue }。 */
        'key:set': async (scope, event) => {
          const locale = event && event.locale ? event.locale : panelLocale
          const raw = event && event.value && typeof event.value === 'object' ? event.value.value : (event ? event.value : undefined)
          const obj = raw && typeof raw === 'object' ? raw : null
          const key = obj ? String(obj.key || '') : (typeof raw === 'string' ? raw : (lastLogin && lastLogin.key ? lastLogin.key : ''))
          const apiKey = obj ? String(obj.apiKey || obj.keyValue || obj.value || '') : (event && typeof event.apiKey === 'string' ? event.apiKey : '')
          if (key === '' || apiKey === '') return { toast: t(locale, 'keyMissing') }
          let res
          try {
            res = await setChannelKey(key, apiKey)
          } catch (error) {
            return { toast: shortToast(t(locale, 'failed', { msg: errText(error) })) }
          }
          if (res && res.ok === true) {
            channelCache = { at: 0, list: [] }
            return { toast: t(locale, 'keySet'), type: 'refresh', id: 'overview' }
          }
          const msg = res && res.error ? String(res.error) : t(locale, 'gatewayDown')
          return { toast: shortToast(t(locale, 'failed', { msg })) }
        },
        /** 签到：如实返回 reason，不假成功。 */
        'checkin:run': async (scope, event) => {
          const locale = event && event.locale ? event.locale : panelLocale
          const raw = event && event.value && typeof event.value === 'object' ? event.value.value : (event && event.value)
          const key = typeof raw === 'string' && raw !== '' ? raw : (lastLogin && lastLogin.key ? lastLogin.key : undefined)
          if (typeof key !== 'string') return { toast: t(locale, 'unknown') }
          const def = CHANNEL_DEFS.find((c) => c.key === key)
          if (!def) return { toast: t(locale, 'unknown') }
          const region = event && event.region ? event.region : (Array.isArray(def.regions) && def.regions[0]) || undefined
          let res
          try {
            res = await channelCheckin(key, { region })
          } catch (error) {
            return { toast: shortToast(t(locale, 'checkinFail', { msg: errText(error) })) }
          }
          if (res && res.ok === true) return { toast: shortToast(t(locale, 'checkinDone', { label: def.label || key })), type: 'refresh', id: 'overview' }
          const reason = res && res.reason ? String(res.reason) : (res && res.error ? String(res.error) : '')
          if (reason !== '') return { toast: shortToast(t(locale, 'checkinFail', { msg: reason })) }
          return { toast: shortToast(t(locale, 'checkinUnsupported')) }
        },
      },
    })

    // ── 设置条目（设置 → 插件） ──────────────────────────────────────
    // 设置 → 插件 里显示 3 个入口：All Auto（开关+摘要）、兜底路由（开关+摘要）、
    // 通道登录（5 个通道的登录态）。点按会打开面板并切到对应页签（见 package.json 的 tab）。
    if (typeof ctx.dshGo.settings === 'function') ctx.dshGo.settings(async (scope, emit) => {
      const [auto, routing, channels] = await Promise.all([
        Promise.resolve(autoSettingsData(ctx)),
        Promise.resolve(routingSettingsData(ctx)),
        channelsSettingsData(ctx),
      ])
      // settings.items 的 id 是固定 3 个（auto / routing / channels），见 package.json
      const loginCount = CHANNEL_DEFS.filter((d) => channels[d.key] && channels[d.key].checked === true).length
      emit({
        auto: auto.enabled || {},
        routing: routing.enabled || {},
        channels: {
          checked: loginCount > 0,
          subtitle: `${loginCount} / ${CHANNEL_DEFS.length} 已登录`,
        },
      })
    })
  })
}
