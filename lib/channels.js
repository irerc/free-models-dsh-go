/**
 * 免费模型各通道在 DSH Go 里的「状态 / 登录 / 退出 / API key / 签到」能力。
 *
 * 通道能力以**本机网关**为主（默认 http://127.0.0.1:8787，端口可用 FMG_PORT 覆盖），
 * DSH Go 宿主路由只作辅助（`/plugins/dsh-connect-workbuddy/usage` 是匿名可读的，
 * 其它宿主路由一律 401，不依赖）。网关没跑时，仍可凭该匿名 usage 路由与
 * `$DSH_HOME` 下的凭据文件（只读，不碰内容）给出保守判定。
 *
 * 判定顺序（probeChannel）：
 *   1. 网关在跑 → `GET /api/channels` 的 regions[].auth.state
 *   2. workbuddy 特例 → 宿主 `GET /plugins/dsh-connect-workbuddy/usage?region=cn|global`
 *   3. 本地凭据文件（$DSH_HOME/.workbuddy-auth.<region>.json 等）
 *   4. 其余 → signedIn:'unknown'
 *
 * 一次 probe 最多 2 个 HTTP 请求，全部短超时（≤800ms），并发执行。
 * 所有导出函数都不抛异常，错误写进返回对象的 error/reason 字段。
 */
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { dshHome, makeTranslator, hostJson, errText } from './util.js'

// ── 可调常量 ──────────────────────────────────────────────────────────
const GATEWAY_DEFAULT_PORT = 8787
/** 单次探测的 HTTP 超时上限（契约要求 ≤800ms）。 */
const PROBE_TIMEOUT_MS = 800
/** 写操作（login/logout/patch/refresh）超时。 */
const ACTION_TIMEOUT_MS = 5000

// ── 文案（中英双语，禁止出现指向外部页面的说法）────────────────────
const T = makeTranslator(
  {
    statusSignedIn: '已登录',
    statusSignedInDetail: '已登录（{detail}）',
    statusSignedOut: '未登录',
    statusAnonymous: '无需登录',
    statusUnknown: '未检测到登录状态',
    statusError: '状态异常',
    loginHintGateway: '在 DSH Go 面板里点「登录」生成授权链接，在浏览器打开后回来轮询即可',
    loginHintApikey: '在 DSH Go 面板里填写 API Key 即可启用',
    loginHintNone: '该通道无需登录，可直接使用',
    loginHintUnknown: '启动本地网关后可在面板内登录',
    detailCredential: '凭据文件',
    detailHeartbeat: '宿主心跳 pid {pid}',
    gatewayDown: '本地网关未运行（{base}）',
    gatewayAuth: '本地网关需要管理令牌，暂时无法读取通道状态',
    gatewayHttp: '本地网关返回 HTTP {status}',
    gatewayTimeout: '本地网关超时',
    unknownChannel: '未知通道：{key}',
    wrongAuthKind: '该通道不用登录（{kind}）',
    noLoginId: '缺少 loginId',
    apiKeyEmpty: 'API Key 为空',
    checkinNoRoute: '网关未提供签到',
    checkinHost401: 'DSH Go 里该接口未开放（401），无法从面板签到',
    checkinNoCheckin: '该通道无签到功能',
    checkinFail: '签到失败：{msg}',
    versionUnknown: '',
  },
  {
    statusSignedIn: 'Signed in',
    statusSignedInDetail: 'Signed in ({detail})',
    statusSignedOut: 'Signed out',
    statusAnonymous: 'No sign-in needed',
    statusUnknown: 'Login state not detected',
    statusError: 'Auth error',
    loginHintGateway: 'Tap "Login" in the DSH Go panel to get an authorization link, open it in a browser, then come back and poll',
    loginHintApikey: 'Enter an API key in the DSH Go panel to enable this channel',
    loginHintNone: 'This channel needs no sign-in',
    loginHintUnknown: 'Start the local gateway to sign in from the panel',
    detailCredential: 'credential file',
    detailHeartbeat: 'host heartbeat pid {pid}',
    gatewayDown: 'Local gateway is not running ({base})',
    gatewayAuth: 'Local gateway requires an admin token; channel state is unavailable',
    gatewayHttp: 'Local gateway returned HTTP {status}',
    gatewayTimeout: 'Local gateway timed out',
    unknownChannel: 'Unknown channel: {key}',
    wrongAuthKind: 'This channel does not use login ({kind})',
    noLoginId: 'Missing loginId',
    apiKeyEmpty: 'API key is empty',
    checkinNoRoute: 'Gateway provides no check-in',
    checkinHost401: 'This endpoint is not exposed in DSH Go (401); cannot check in from the panel',
    checkinNoCheckin: 'This channel has no check-in',
    checkinFail: 'Check-in failed: {msg}',
    versionUnknown: '',
  },
)

const isEn = (locale) => String(locale || '').startsWith('en')
const L = (locale, key, vars) => T(locale, key, vars)

// ── 区域文案与校验 ────────────────────────────────────────────────────
/**
 * 网关 region → 可读区域名（中英双语）。
 * 键取网关返回的 region id；未收录的 id 回退为原样字符串（不抛）。
 */
export const REGION_LABELS = {
  cn: { zh: '国内', en: 'CN' },
  global: { zh: '国际', en: 'Global' },
  'qoder-cn': { zh: '国内', en: 'Qoder CN' },
  qoder: { zh: '国际', en: 'Qoder Global' },
}

/**
 * 取某个 region 的区域名（纯区域名，不含通道名；通道名由调用方自行拼接）。
 * 未收录的 region 原样返回 id；region 为空时返回 'default'。
 */
export function regionLabelOf(region, locale = 'zh') {
  const id = region === undefined || region === null || region === '' ? 'default' : String(region)
  const entry = REGION_LABELS[id]
  if (!entry) return id
  return isEn(locale) ? entry.en : entry.zh
}

/**
 * 「通道 label · 区域名」整行文案（channels.js 内部探测结果用）。
 * 兼容 regionLabelOf(region, locale) 的纯区域名用法，另给整行拼接的便利重载。
 */
function regionStatusLabel(def, region, locale) {
  const channel = def && typeof def.label === 'string' && def.label !== '' ? def.label : ''
  const name = regionLabelOf(region, locale)
  return channel !== '' ? channel + ' · ' + name : name
}

/** region 是否在通道定义允许的列表里（不抛）。 */
export function isValidRegion(def, region) {
  try {
    if (!def || !Array.isArray(def.regions)) return false
    return typeof region === 'string' && region !== '' && def.regions.includes(region)
  } catch {
    return false
  }
}

// ── 通道定义 ──────────────────────────────────────────────────────────
/**
 * 5 个通道。`gateway` 是网关 /api/channels 里的 id；`authKind` 决定登录形态：
 *   - 'browser' → 需要走网关 /login + /login/poll 的授权流程
 *   - 'apikey'  → 用 PATCH /api/channels/:id {apiKey}（kilo）
 *   - 'none'    → 无需登录（opencode）
 * `regions` 是网关接受的 region 列表（网关无 regions 的通道用 'default'）。
 * `stateFiles` 是旧版宿主插件留下的状态文件（只读兜底）。
 */
export const CHANNEL_DEFS = [
  {
    key: 'workbuddy',
    label: 'WorkBuddy',
    gateway: 'workbuddy',
    authKind: 'browser',
    loginKind: 'browser',
    regions: ['cn', 'global'],
    usageRegions: ['cn', 'global'],
    stateFiles: ['.workbuddy-auth.cn.json', '.workbuddy-auth.global.json', '.workbuddy-device.json', '.workbuddy-host-heartbeat.json'],
    canCheckin: true,
    checkinHostPath: '/plugins/dsh-connect-workbuddy/checkin',
  },
  {
    key: 'qoder',
    label: 'Qoder',
    gateway: 'qoder',
    authKind: 'browser',
    loginKind: 'browser',
    regions: ['qoder-cn', 'qoder'],
    stateFiles: ['.qoder-device.json', '.qoder-auth.json'],
    canCheckin: false,
  },
  {
    key: 'cursor',
    label: 'Cursor',
    gateway: 'cursor',
    authKind: 'browser',
    loginKind: 'browser',
    regions: ['default'],
    stateFiles: ['.cursor-auth.json'],
    canCheckin: false,
  },
  {
    key: 'kilo',
    label: 'Kilo',
    gateway: 'kilo',
    authKind: 'apikey',
    loginKind: 'apikey',
    regions: ['default'],
    stateFiles: ['.kilo-gateway.json'],
    canCheckin: false,
  },
  {
    key: 'opencode',
    label: 'OpenCode',
    gateway: 'opencode',
    authKind: 'none',
    loginKind: 'none',
    regions: ['default'],
    stateFiles: [],
    canCheckin: false,
  },
]

/** 按 key 找通道定义；找不到返回 undefined（不抛）。 */
function defOf(key) {
  return CHANNEL_DEFS.find((d) => d.key === key) || CHANNEL_DEFS.find((d) => d.gateway === key)
}

/** 各通道的状态文件路径（`$DSH_HOME` 下，存在才返回）。 */
export function stateFilesOf(def) {
  try {
    const home = dshHome()
    return ((def && def.stateFiles) || []).map((name) => join(home, name)).filter((f) => existsSync(f))
  } catch {
    return []
  }
}

/** 只读一个小 JSON 文件（不抛）。 */
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** 存在就返回 `{ ok:true, file }`（后续按需懒读，避免触碰文件内容）。 */
function fileCheck(file) {
  try {
    return existsSync(file)
  } catch {
    return false
  }
}

// ── 组合信号（保留调用方的 AbortSignal，自己清理定时器）──────────────
/**
 * 把调用方的 signal 与一个 timeout 组合成一个 AbortSignal：
 *   - 统一用手写分支（AbortController + setTimeout，`dispose()` 里 clearTimeout）
 *   - 定时器**不 unref**：`AbortSignal.timeout()` 的原生定时器在 Node 里是 unref 语义，
 *     当没有别的 ref 句柄时（短生命周期脚本、插件加载早期）会判定事件循环为空而静默退出，
 *     await 永远拿不到结果（退出码 13，Warning: Detected unsettled top-level await）。
 *   - 不 unref 才能让事件循环撑到超时触发；`dispose()` 在 finally 里 clearTimeout 收尾。
 * `dispose()` 一定要在 finally 里调用。
 */
function combinedSignal(signal, timeoutMs) {
  const limit = Math.max(1, Number(timeoutMs) || PROBE_TIMEOUT_MS)
  const ac = new AbortController()
  const timer = setTimeout(() => {
    try { ac.abort(new DOMException('timeout', 'TimeoutError')) } catch { try { ac.abort() } catch {} }
  }, limit)
  let onAbort = null
  const sourceSignal = signal && typeof signal === 'object' && typeof signal.addEventListener === 'function' ? signal : null
  if (sourceSignal) {
    if (sourceSignal.aborted) {
      try { ac.abort() } catch {}
    } else {
      onAbort = () => { try { ac.abort() } catch {} }
      try { sourceSignal.addEventListener('abort', onAbort, { once: true }) } catch { onAbort = null }
    }
  }
  const dispose = () => {
    clearTimeout(timer)
    if (onAbort && sourceSignal) {
      try { sourceSignal.removeEventListener('abort', onAbort) } catch {}
    }
  }
  return { signal: ac.signal, dispose }
}

// ── 网关请求 ──────────────────────────────────────────────────────────
/**
 * 网关配置文件的候选路径（按优先级）：
 *   1) `$HOME/.free-models-gateway/config.json` —— 网关实际读写的位置（`~/.free-models-gateway`）
 *   2) `$DSH_HOME/.free-models-gateway/config.json` —— 旧版 / 自定义 DSH_HOME 布局
 * 路径全部在这里拼，gatewayConfigFile 只做存在性选择；都不会抛。
 */
function gatewayConfigCandidates() {
  const out = []
  try {
    const home = homedir()
    if (typeof home === 'string' && home !== '') out.push(join(home, '.free-models-gateway', 'config.json'))
  } catch {}
  try {
    const dsh = dshHome()
    if (typeof dsh === 'string' && dsh !== '') {
      const p = join(dsh, '.free-models-gateway', 'config.json')
      if (!out.includes(p)) out.push(p)
    }
  } catch {}
  return out
}

/** 网关实际使用的配置文件（第一个存在的候选；一个都不存在时返回首个候选）。 */
function gatewayConfigFile() {
  try {
    const list = gatewayConfigCandidates()
    for (const file of list) {
      if (existsSync(file)) return file
    }
    return list.length > 0 ? list[0] : ''
  } catch {
    return ''
  }
}

/** 读网关配置文件里的 `listen.port`（读不到/解析失败/非法返回 0，不抛）。 */
function configuredGatewayPort() {
  try {
    for (const file of gatewayConfigCandidates()) {
      if (!existsSync(file)) continue
      const json = readJson(file)
      const port = json && typeof json === 'object' && json.listen && typeof json.listen === 'object'
        ? json.listen.port
        : undefined
      const n = typeof port === 'number' ? port : (typeof port === 'string' && port.trim() !== '' ? Number(port.trim()) : NaN)
      if (Number.isInteger(n) && n > 0 && n <= 65535) return n
    }
    return 0
  } catch {
    return 0
  }
}

/** 网关基址：`FMG_PORT` 环境变量 > 配置文件 listen.port > 8787（都不抛）。 */
export function gatewayBase() {
  const raw = typeof process.env.FMG_PORT === 'string' ? process.env.FMG_PORT.trim() : ''
  let port = /^\d{1,5}$/.test(raw) ? Number(raw) : 0
  if (!(port > 0 && port <= 65535)) port = configuredGatewayPort() || GATEWAY_DEFAULT_PORT
  return `http://127.0.0.1:${port}`
}

/**
 * 调本机网关的一个 JSON 接口（不抛）。
 * 返回 `{ ok, status, body, error?, url, base }`；超时/不可达时 status=0。
 * 除了 AbortSignal 之外再用一个不 unref 的 setTimeout 做 Promise.race 兜底：
 * 即便某个 fetch 实现不响应 abort，也会在 timeoutMs 后返回，且 timer 不会因 unref
 * 让事件循环提前判空（见 combinedSignal 注释）。
 */
async function gatewayJson(path, { method = 'GET', body, signal, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const base = gatewayBase()
  const url = base + path
  const init = { method, signal: undefined }
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' }
    init.body = typeof body === 'string' ? body : JSON.stringify(body)
  }
  const limit = Math.max(1, Number(timeoutMs) || PROBE_TIMEOUT_MS)
  const combined = combinedSignal(signal, limit)
  let raceTimer = null
  try {
    let res = await Promise.race([
      fetch(url, { ...init, signal: combined.signal }),
      new Promise((_, reject) => {
        raceTimer = setTimeout(() => {
          try {
            const e = new Error('timeout')
            e.name = 'TimeoutError'
            reject(e)
          } catch { reject(new Error('timeout')) }
        }, limit + 30)
      }),
    ])
    let json = null
    try {
      const text = await res.text()
      if (text !== '') {
        try { json = JSON.parse(text) } catch { json = null }
      }
    } catch {}
    const errMsg = json && json.error && typeof json.error === 'object' && typeof json.error.message === 'string'
      ? json.error.message
      : undefined
    return { ok: res.ok === true, status: res.status, body: json, ...(errMsg !== undefined ? { error: errMsg } : {}), base }
  } catch (error) {
    return { ok: false, status: 0, body: null, error: errText(error), base }
  } finally {
    if (raceTimer !== null) clearTimeout(raceTimer)
    combined.dispose()
  }
}

/** 网关返回是否 `{ok:true}`（或 2xx 且无 error）。 */
function isOk(res) {
  if (!res) return false
  if (res.status === 0) return false
  if (res.ok !== true) return false
  if (res.body && typeof res.body === 'object' && res.body.error) return false
  return true
}

/** 把网关错误对象变成一行可读文本。 */
function gatewayErrText(res, locale = 'zh') {
  if (!res) return L(locale, 'gatewayDown', { base: gatewayBase().replace(/^https?:\/\//, '') })
  const base = String(res.base || gatewayBase()).replace(/^https?:\/\//, '')
  if (res.status === 0) {
    const msg = String(res.error || '')
    if (/timeout/i.test(msg)) return L(locale, 'gatewayTimeout')
    return L(locale, 'gatewayDown', { base })
  }
  if (res.status === 401) return L(locale, 'gatewayAuth')
  if (res.error) return String(res.error)
  return L(locale, 'gatewayHttp', { status: res.status })
}

// ── 网关状态 ──────────────────────────────────────────────────────────
/**
 * 网关是否在跑（短超时，不抛）。
 * 打 `GET /api/status`；若返回 401（网关在跑但需要管理令牌）仍判 up=true，
 * 并附 `authRequired:true`。
 * → `{ up, base, version?, listen?, error?, authRequired? }`
 */
export async function gatewayStatus({ signal } = {}) {
  const base = gatewayBase()
  const res = await gatewayJson('/api/status', { signal, timeoutMs: PROBE_TIMEOUT_MS })
  const out = { up: false, base: base.replace(/^https?:\/\//, '') }
  if (res.status === 401) {
    out.up = true
    out.authRequired = true
    out.error = L('zh', 'gatewayAuth')
    return out
  }
  if (res.status === 0 || !res.ok) {
    out.error = gatewayErrText(res, 'zh')
    if (res.status > 0) out.httpStatus = res.status
    return out
  }
  out.up = true
  if (res.body && typeof res.body === 'object') {
    if (typeof res.body.version === 'string') out.version = res.body.version
    if (res.body.listen !== undefined) out.listen = res.body.listen
  }
  return out
}

// ── probeChannel ──────────────────────────────────────────────────────
/**
 * 网关某条通道的 auth.state → 单区域表态。
 * 映射：logged-in→yes（detail 取 account）；error→no（detail 取 auth.detail）；
 *       logged-out/expired→no；anonymous→anonymous；其它→unknown。
 * 返回 `{ signedIn, detail }`（statusText 由调用方按 locale 生成，避免重复文案）。
 */
function authStateOf(auth, locale) {
  const a = auth && typeof auth === 'object' ? auth : {}
  const state = typeof a.state === 'string' ? a.state : ''
  if (state === 'logged-in') {
    const acct = a.account !== undefined && a.account !== null && String(a.account) !== '' ? String(a.account) : ''
    return { signedIn: 'yes', detail: acct, statusText: acct !== '' ? L(locale, 'statusSignedInDetail', { detail: acct }) : L(locale, 'statusSignedIn') }
  }
  if (state === 'error') {
    const detail = typeof a.detail === 'string' ? a.detail : ''
    return { signedIn: 'no', detail, statusText: detail !== '' ? L(locale, 'statusError') + '：' + detail : L(locale, 'statusError') }
  }
  if (state === 'logged-out' || state === 'expired') return { signedIn: 'no', detail: '', statusText: L(locale, 'statusSignedOut') }
  if (state === 'anonymous') return { signedIn: 'anonymous', detail: '', statusText: L(locale, 'statusAnonymous') }
  return { signedIn: 'unknown', detail: '', statusText: L(locale, 'statusUnknown') }
}

/**
 * 网关 `/api/channels` 里找 id 相同的通道并归一 auth 状态。
 * 保留旧聚合返回值（signedIn/detail/statusText：任一区已登录优先），
 * 另加 `regions` 数组（逐区 `{ id, signedIn, detail, statusText }`）。
 * 聚合无结论（全 unknown）时仍返回 null，由调用方继续走兜底。
 */
function normalizeGatewayChannel(ch, locale) {
  const rawRegions = Array.isArray(ch.regions) ? ch.regions : []
  const perRegion = rawRegions.map((r) => {
    const id = r && r.id !== undefined ? String(r.id) : 'default'
    const mapped = authStateOf(r && r.auth, locale)
    return {
      id,
      label: regionLabelOf(id, locale),
      signedIn: mapped.signedIn,
      detail: mapped.detail,
      statusText: mapped.statusText,
    }
  })

  const accounts = []
  let anyError = ''
  let anyLoggedOut = false
  let anyAnonymous = false
  for (const r of perRegion) {
    if (r.signedIn === 'yes') {
      if (r.detail !== '') accounts.push(r.detail)
    } else if (r.signedIn === 'no' && r.detail !== '') {
      if (!anyError) anyError = r.detail
    } else if (r.signedIn === 'no') {
      anyLoggedOut = true
    } else if (r.signedIn === 'anonymous') {
      anyAnonymous = true
    }
  }
  if (accounts.length > 0) {
    const detail = [...new Set(accounts)].join(' / ')
    return { signedIn: 'yes', detail, statusText: L(locale, 'statusSignedInDetail', { detail }), regions: perRegion }
  }
  if (anyError !== '') {
    return { signedIn: 'no', detail: anyError, statusText: L(locale, 'statusError') + '：' + anyError, regions: perRegion }
  }
  if (anyLoggedOut) {
    return { signedIn: 'no', detail: '', statusText: L(locale, 'statusSignedOut'), regions: perRegion }
  }
  if (anyAnonymous) {
    return { signedIn: 'anonymous', detail: '', statusText: L(locale, 'statusAnonymous'), regions: perRegion }
  }
  // 网关认得这个通道但报不出状态（极少见）：如实说未知
  return null
}

/**
 * workbuddy：宿主匿名 usage 路由（即使网关没跑也 200）。
 * 并发查 cn / global 两区（最多 2 个请求，短超时），两区结果都保留：
 *   status 映射：signed-in→yes、signed-out/expired→no、anonymous→anonymous、
 *                error→no（detail 取 auth.detail）、其它→unknown。
 * 返回 `{ signedIn, detail, statusText, regions }`；两区都没给明确结论时返回 null
 * （由调用方走网关 / 凭据文件兜底）。
 * 聚合口径：任一区 yes → yes（detail 为各区账号拼接）；否则有明确 no → no；
 *           否则有 anonymous → anonymous；否则 null（全 unknown / 请求失败）。
 */
async function probeWorkbuddyUsage(signal, locale, timeoutMs = PROBE_TIMEOUT_MS) {
  const regionIds = ['cn', 'global']
  const parts = await Promise.all(regionIds.map(async (region) => {
    const res = await hostJson('/plugins/dsh-connect-workbuddy/usage?region=' + encodeURIComponent(region), { signal, timeoutMs })
    return { region, res }
  }))

  const regions = parts.map(({ region, res }) => {
    const label = regionLabelOf(region, locale)
    const okBody = res && res.ok === true && res.body && typeof res.body === 'object' ? res.body : null
    const status = okBody ? okBody.status : undefined
    if (status === 'signed-in') {
      const accounts = Array.isArray(okBody.accounts) ? okBody.accounts : []
      const acct = accounts.length > 0
        ? (typeof accounts[0] === 'string' ? accounts[0] : (accounts[0] && (accounts[0].name || accounts[0].email || accounts[0].account || accounts[0].id)) || '')
        : ''
      const detail = acct !== '' ? String(acct) : (region === 'cn' ? 'CN' : 'Global')
      return { id: region, label, signedIn: 'yes', detail, statusText: L(locale, 'statusSignedInDetail', { detail }) }
    }
    if (status === 'signed-out' || status === 'expired') {
      return { id: region, label, signedIn: 'no', detail: '', statusText: L(locale, 'statusSignedOut') }
    }
    if (status === 'anonymous') {
      return { id: region, label, signedIn: 'anonymous', detail: '', statusText: L(locale, 'statusAnonymous') }
    }
    if (status === 'error') {
      const detail = typeof okBody.detail === 'string' ? okBody.detail : (typeof okBody.error === 'string' ? okBody.error : '')
      return {
        id: region,
        label,
        signedIn: 'no',
        detail,
        statusText: detail !== '' ? L(locale, 'statusError') + '：' + detail : L(locale, 'statusError'),
      }
    }
    return { id: region, label, signedIn: 'unknown', detail: '', statusText: L(locale, 'statusUnknown') }
  })

  const signedInRegions = regions.filter((r) => r.signedIn === 'yes')
  if (signedInRegions.length > 0) {
    const detail = [...new Set(signedInRegions.map((r) => r.detail).filter((d) => d !== ''))].join(' / ')
    return {
      signedIn: 'yes',
      detail,
      statusText: detail !== '' ? L(locale, 'statusSignedInDetail', { detail }) : L(locale, 'statusSignedIn'),
      regions,
    }
  }
  const signedOut = regions.find((r) => r.signedIn === 'no')
  if (signedOut) {
    const detail = signedOut.detail || ''
    return {
      signedIn: 'no',
      detail,
      statusText: detail !== '' ? L(locale, 'statusError') + '：' + detail : L(locale, 'statusSignedOut'),
      regions,
    }
  }
  const anonymous = regions.find((r) => r.signedIn === 'anonymous')
  if (anonymous) {
    return { signedIn: 'anonymous', detail: '', statusText: L(locale, 'statusAnonymous'), regions }
  }
  // 两区都没给出明确结论：返回 null，让调用方走网关/凭据兜底
  return null
}

/** 本地凭据文件兜底（只读）。 */
function probeCredentialFiles(def, locale) {
  const home = dshHome()
  const files = (def.stateFiles || []).map((name) => join(home, name)).filter((f) => fileCheck(f))
  if (files.length === 0) return null
  // 只需知道 `.workbuddy-auth.<region>.json` 这类凭据在位即可（不读内容）
  const authExists = files.some((f) => /\.workbuddy-auth\.[^.]+\.json$/.test(f))
  if (!authExists) return null
  const heartbeatPath = join(home, '.workbuddy-host-heartbeat.json')
  let detail = L(locale, 'detailCredential')
  if (fileCheck(heartbeatPath)) {
    const hb = readJson(heartbeatPath)
    if (hb && typeof hb === 'object' && hb.pid !== undefined) {
      detail = L(locale, 'detailCredential') + ' · ' + L(locale, 'detailHeartbeat', { pid: String(hb.pid) })
    }
  }
  return {
    signedIn: 'yes',
    detail,
    statusText: L(locale, 'statusSignedInDetail', { detail }),
    files,
  }
}

/**
 * 通道状态（不抛；永不因为 401 就把用户引到外部页面）。
 * 判定顺序：网关 → workbuddy usage 匿名路由 → 凭据文件 → unknown。
 * 一次最多 2 个 HTTP 请求（并发、短超时）。
 *
 * → { key, label, signedIn:'yes'|'no'|'anonymous'|'unknown', detail, statusText,
 *     regions:[{ id, label, signedIn, detail, statusText }],
 *     loginHint, loginKind, canCheckin, files, gateway, authKind? }
 */
export async function probeChannel(key, { signal, locale = 'zh' } = {}) {
  let def
  try {
    def = defOf(key)
  } catch {
    def = undefined
  }
  const loc = locale || 'zh'
  if (!def) {
    return {
      key: String(key),
      label: String(key),
      signedIn: 'unknown',
      detail: '',
      statusText: L(loc, 'statusUnknown'),
      regions: [{ id: 'default', label: regionLabelOf('default', loc), signedIn: 'unknown', detail: '', statusText: L(loc, 'statusUnknown') }],
      loginHint: L(loc, 'loginHintUnknown'),
      loginKind: 'unknown',
      authKind: 'unknown',
      canCheckin: false,
      files: [],
      gateway: false,
    }
  }

  const out = {
    key: def.key,
    label: def.label,
    signedIn: 'unknown',
    detail: '',
    statusText: L(loc, 'statusUnknown'),
    regions: [],
    loginHint: '',
    loginKind: def.loginKind || 'unknown',
    canCheckin: def.canCheckin === true,
    files: stateFilesOf(def),
    gateway: false,
    authKind: def.authKind || 'unknown',
  }

  /** 按当前顶层结论生成单区域行（无分区数据时的统一形状）。 */
  const singleRegionOf = (id) => ({
    id: id === undefined || id === null || id === '' ? 'default' : String(id),
    label: regionLabelOf(id === undefined || id === null || id === '' ? 'default' : String(id), loc),
    signedIn: out.signedIn,
    detail: out.detail,
    statusText: out.statusText,
  })

  try {
    // 1) 网关：GET /api/channels（一次请求即可知 up + 通道表）
    // workbuddy 的宿主 usage 路由与网关请求并发（最多 2 个请求，各自短超时）。
    const channelsPromise = gatewayJson('/api/channels', { signal, timeoutMs: PROBE_TIMEOUT_MS })
    const usagePromise = def.key === 'workbuddy'
      ? probeWorkbuddyUsage(signal, loc, PROBE_TIMEOUT_MS)
      : Promise.resolve(null)
    const [channelsRes, usage] = await Promise.all([channelsPromise, usagePromise])

    // 网关是否在跑：2xx 或 401（网关在跑但需要管理令牌）都算在跑
    const gatewayUp = channelsRes.status > 0 && (channelsRes.ok === true || channelsRes.status === 401)

    if (channelsRes.ok === true && channelsRes.body && Array.isArray(channelsRes.body.channels)) {
      const ch = channelsRes.body.channels.find((c) => c && c.id === def.gateway) || null
      if (ch) {
        const norm = normalizeGatewayChannel(ch, loc)
        if (norm) {
          out.signedIn = norm.signedIn
          out.detail = norm.detail
          out.statusText = norm.statusText
          out.regions = Array.isArray(norm.regions) && norm.regions.length > 0 ? norm.regions : [singleRegionOf(def.regions && def.regions[0])]
          out.gateway = true
          out.loginHint = loginHintFor(def, loc)
          return out
        }
      }
      // 网关在跑但通道表里没有 / 状态缺失 → 继续走后续兜底
    }

    // 2) workbuddy 特例：宿主匿名 usage 路由（即使网关没跑也 200）
    if (usage) {
      out.signedIn = usage.signedIn
      out.detail = usage.detail
      out.statusText = usage.statusText
      out.regions = Array.isArray(usage.regions) && usage.regions.length > 0 ? usage.regions : [singleRegionOf(def.regions && def.regions[0])]
      out.gateway = gatewayUp
      out.loginHint = loginHintFor(def, loc)
      return out
    }

    // 3) 本地凭据文件（只读）
    const fromFiles = probeCredentialFiles(def, loc)
    if (fromFiles) {
      out.signedIn = fromFiles.signedIn
      out.detail = fromFiles.detail
      out.statusText = fromFiles.statusText
      out.files = fromFiles.files
      out.regions = [singleRegionOf(def.regions && def.regions[0])]
      out.gateway = gatewayUp
      out.loginHint = loginHintFor(def, loc)
      return out
    }

    // 4) 兜底
    out.signedIn = 'unknown'
    out.statusText = L(loc, 'statusUnknown')
    out.loginHint = loginHintFor(def, loc)
    out.gateway = gatewayUp
    // 网关在跑但需要管理令牌时，把原因记进 detail（不污染 statusText 的未知语义）
    if (channelsRes.status === 401) out.detail = L(loc, 'gatewayAuth')
    out.regions = [singleRegionOf(def.regions && def.regions[0])]
    return out
  } catch (error) {
    // 理论上不会到这里（helper 全都不抛），但兜住
    out.loginHint = loginHintFor(def, loc)
    out.detail = errText(error)
    out.regions = [singleRegionOf(def.regions && def.regions[0])]
    return out
  }
}

/** 按通道流形态给出「下一步该做什么」。 */
function loginHintFor(def, locale) {
  if (def.authKind === 'none') return L(locale, 'loginHintNone')
  if (def.authKind === 'apikey') return L(locale, 'loginHintApikey')
  return L(locale, 'loginHintGateway')
}

// ── 登录流程 ──────────────────────────────────────────────────────────
/**
 * 登录第一步：POST `/api/channels/:id/login`。
 * → 成功 `{ ok:true, loginId, verificationUrl, userCode?, instructions?, expiresInSec?, region }`
 * → 失败 `{ ok:false, error }`
 */
export async function startChannelLogin(key, { region, signal } = {}) {
  try {
    const def = defOf(key)
    if (!def) return { ok: false, error: L('zh', 'unknownChannel', { key: String(key) }) }

    if (def.authKind === 'none') return { ok: false, error: L('zh', 'wrongAuthKind', { kind: 'none' }) }
    if (def.authKind === 'apikey') return { ok: false, error: L('zh', 'wrongAuthKind', { kind: 'apikey' }) }

    const useRegion = typeof region === 'string' && region !== '' ? region : (Array.isArray(def.regions) ? def.regions[0] : 'default')
    // 直接 POST 登录接口；status===0 就是网关没跑（一次请求即可判定，不再额外打 /api/status）
    const res = await gatewayJson(`/api/channels/${encodeURIComponent(def.gateway)}/login`, {
      method: 'POST',
      body: { region: useRegion },
      signal,
      timeoutMs: ACTION_TIMEOUT_MS,
    })
    if (res.status === 0) {
      return { ok: false, error: L('zh', 'gatewayDown', { base: String(res.base || gatewayBase()).replace(/^https?:\/\//, '') }), gateway: false }
    }
    if (!res.ok || !res.body || typeof res.body !== 'object') {
      return { ok: false, error: gatewayErrText(res, 'zh'), status: res.status }
    }
    const b = res.body
    if (typeof b.loginId !== 'string' || b.loginId === '') {
      return { ok: false, error: res.error || L('zh', 'gatewayHttp', { status: res.status }) }
    }
    return {
      ok: true,
      loginId: b.loginId,
      verificationUrl: typeof b.verificationUrl === 'string' ? b.verificationUrl : '',
      userCode: typeof b.userCode === 'string' ? b.userCode : '',
      expiresInSec: typeof b.expiresInSec === 'number' ? b.expiresInSec : 0,
      instructions: typeof b.instructions === 'string' ? b.instructions : '',
      region: useRegion,
    }
  } catch (error) {
    return { ok: false, error: errText(error) }
  }
}

/**
 * 登录轮询：POST `/api/channels/:id/login/poll`。
 * → `{ done, account?, error?, ok? }`；网络/网关错误时 `{ done:false, error }`
 */
export async function pollChannelLogin(key, loginId, { region, signal } = {}) {
  try {
    const def = defOf(key)
    if (!def) return { done: false, error: L('zh', 'unknownChannel', { key: String(key) }) }
    if (typeof loginId !== 'string' || loginId === '') return { done: false, error: L('zh', 'noLoginId') }
    const useRegion = typeof region === 'string' && region !== '' ? region : (Array.isArray(def.regions) ? def.regions[0] : 'default')
    const res = await gatewayJson(`/api/channels/${encodeURIComponent(def.gateway)}/login/poll`, {
      method: 'POST',
      body: { loginId, region: useRegion },
      signal,
      timeoutMs: ACTION_TIMEOUT_MS,
    })
    if (!res.ok || !res.body || typeof res.body !== 'object') {
      return { done: false, error: gatewayErrText(res, 'zh'), status: res.status }
    }
    const b = res.body
    const out = { done: b.done === true }
    if (b.account !== undefined && b.account !== null && String(b.account) !== '') out.account = String(b.account)
    if (b.error !== undefined && b.error !== null && String(b.error) !== '') out.error = String(b.error)
    return out
  } catch (error) {
    return { done: false, error: errText(error) }
  }
}

/**
 * 退出登录：POST `/api/channels/:id/logout`。
 * → `{ ok, status?, error? }`
 */
export async function logoutChannel(key, { region, signal } = {}) {
  try {
    const def = defOf(key)
    if (!def) return { ok: false, error: L('zh', 'unknownChannel', { key: String(key) }) }
    if (def.authKind === 'none') return { ok: false, error: L('zh', 'wrongAuthKind', { kind: 'none' }) }
    const useRegion = typeof region === 'string' && region !== '' ? region : (Array.isArray(def.regions) ? def.regions[0] : 'default')
    const res = await gatewayJson(`/api/channels/${encodeURIComponent(def.gateway)}/logout`, {
      method: 'POST',
      body: { region: useRegion },
      signal,
      timeoutMs: ACTION_TIMEOUT_MS,
    })
    if (isOk(res)) return { ok: true }
    return { ok: false, error: gatewayErrText(res, 'zh'), status: res.status }
  } catch (error) {
    return { ok: false, error: errText(error) }
  }
}

/**
 * 写 API key（kilo 等）：PATCH `/api/channels/:id { apiKey }`。
 * 空值直接失败。→ `{ ok: true }` / `{ ok:false, error }`
 */
export async function setChannelKey(key, apiKey, { signal } = {}) {
  try {
    const def = defOf(key)
    if (!def) return { ok: false, error: L('zh', 'unknownChannel', { key: String(key) }) }
    if (def.authKind === 'none') return { ok: false, error: L('zh', 'wrongAuthKind', { kind: 'none' }) }
    if (typeof apiKey !== 'string' || apiKey.trim() === '') return { ok: false, error: L('zh', 'apiKeyEmpty') }
    const res = await gatewayJson(`/api/channels/${encodeURIComponent(def.gateway)}`, {
      method: 'PATCH',
      body: { apiKey: apiKey.trim() },
      signal,
      timeoutMs: ACTION_TIMEOUT_MS,
    })
    if (isOk(res)) return { ok: true }
    return { ok: false, error: gatewayErrText(res, 'zh'), status: res.status }
  } catch (error) {
    return { ok: false, error: errText(error) }
  }
}

// ── 签到 ──────────────────────────────────────────────────────────────
/**
 * 签到：网关**没有**签到路由（/api/channels/:id/checkin 会 404）。
 * 只有 workbuddy 在 DSH Go 有宿主路由 `/plugins/dsh-connect-workbuddy/checkin`，
 * 但 DSH Go 对它返回 401。如实汇报，绝不假成功。
 *
 * → `{ ok:false, status, body, reason?, error? }`
 */
export async function channelCheckin(key, { region, signal } = {}) {
  try {
    const def = defOf(key)
    if (!def) return { ok: false, status: 0, body: null, reason: L('zh', 'unknownChannel', { key: String(key) }) }
    if (def.canCheckin !== true || !def.checkinHostPath) {
      return { ok: false, status: 0, body: null, reason: L('zh', 'checkinNoCheckin') }
    }
    const useRegion = typeof region === 'string' && region !== '' ? region : (Array.isArray(def.regions) ? def.regions[0] : 'default')

    // 先确认网关是否提供签到路由：网关没有该路由，直接跳过（404 无意义）
    // 唯一存在签到路由的是 workbuddy 的宿主路由。
    const path = def.checkinHostPath + '?region=' + encodeURIComponent(useRegion)
    const res = await hostJson(path, { method: 'POST', body: {}, signal, timeoutMs: ACTION_TIMEOUT_MS })
    if (res && res.ok === true) {
      // 真做成了才报 ok
      return { ok: true, status: res.status, body: res.body }
    }
    if (res && res.status === 401) {
      return { ok: false, status: 401, body: res.body ?? null, reason: L('zh', 'checkinHost401') }
    }
    if (res && res.status === 404) {
      return { ok: false, status: 404, body: res.body ?? null, reason: L('zh', 'checkinNoRoute') }
    }
    if (res && res.status > 0) {
      const msg = (res.body && typeof res.body === 'object' && res.body.error && (res.body.error.message || res.body.error)) || res.error || ''
      return { ok: false, status: res.status, body: res.body ?? null, reason: msg !== '' ? L('zh', 'checkinFail', { msg: String(msg) }) : L('zh', 'gatewayHttp', { status: res.status }) }
    }
    return { ok: false, status: 0, body: null, reason: L('zh', 'checkinNoRoute') }
  } catch (error) {
    return { ok: false, status: 0, body: null, reason: errText(error) }
  }
}
