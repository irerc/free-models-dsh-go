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
/** 网关基址：`FMG_PORT` 覆盖端口，默认 8787。 */
function gatewayBase() {
  const raw = typeof process.env.FMG_PORT === 'string' ? process.env.FMG_PORT.trim() : ''
  const port = /^\d{1,5}$/.test(raw) ? Number(raw) : GATEWAY_DEFAULT_PORT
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
/** 网关 `/api/channels` 里找 id 相同的通道并归一 auth 状态。 */
function normalizeGatewayChannel(ch, locale) {
  const regions = Array.isArray(ch.regions) ? ch.regions : []
  const states = regions.map((r) => ({
    id: r && r.id !== undefined ? String(r.id) : 'default',
    auth: (r && r.auth) || {},
  }))
  const accounts = []
  let anyError = ''
  let anyLoggedOut = false
  let anyAnonymous = false
  for (const { auth } of states) {
    const state = auth && typeof auth.state === 'string' ? auth.state : ''
    if (state === 'logged-in') {
      const acct = auth && auth.account !== undefined && auth.account !== null && String(auth.account) !== '' ? String(auth.account) : ''
      if (acct !== '') accounts.push(acct)
    } else if (state === 'error') {
      if (!anyError && auth && typeof auth.detail === 'string' && auth.detail !== '') anyError = auth.detail
    } else if (state === 'logged-out' || state === 'expired') {
      anyLoggedOut = true
    } else if (state === 'anonymous') {
      anyAnonymous = true
    }
  }
  if (accounts.length > 0) {
    const detail = [...new Set(accounts)].join(' / ')
    return { signedIn: 'yes', detail, statusText: L(locale, 'statusSignedInDetail', { detail }) }
  }
  if (anyError !== '') {
    return { signedIn: 'no', detail: anyError, statusText: L(locale, 'statusError') + '：' + anyError }
  }
  if (anyLoggedOut) {
    return { signedIn: 'no', detail: '', statusText: L(locale, 'statusSignedOut') }
  }
  if (anyAnonymous) {
    return { signedIn: 'anonymous', detail: '', statusText: L(locale, 'statusAnonymous') }
  }
  // 网关认得这个通道但报不出状态（极少见）：如实说未知
  return null
}

/** workbuddy：宿主匿名 usage 路由（即使网关没跑也 200）。 */
async function probeWorkbuddyUsage(signal, locale, timeoutMs = PROBE_TIMEOUT_MS) {
  // 只有一个 region（cn）的 usage 探测即可知道 workbuddy 的登录态；
  // cn 拿不到 signed-in 时再看 global。总请求数 ≤ 2（并发发出）。
  const regions = ['cn', 'global']
  const parts = await Promise.all(regions.map(async (region) => {
    const res = await hostJson('/plugins/dsh-connect-workbuddy/usage?region=' + encodeURIComponent(region), { signal, timeoutMs })
    return { region, res }
  }))
  for (const { region, res } of parts) {
    if (!res || res.ok !== true || !res.body || typeof res.body !== 'object') continue
    const status = res.body.status
    if (status === 'signed-in') {
      const accounts = Array.isArray(res.body.accounts) ? res.body.accounts : []
      const acct = accounts.length > 0
        ? (typeof accounts[0] === 'string' ? accounts[0] : (accounts[0] && (accounts[0].name || accounts[0].email || accounts[0].account || accounts[0].id)) || '')
        : ''
      const detail = acct !== '' ? String(acct) : (region === 'cn' ? 'CN' : 'Global')
      return { signedIn: 'yes', detail, statusText: L(locale, 'statusSignedInDetail', { detail }) }
    }
  }
  // 两个 region 都没给出 signed-in：只要有一个明确 signed-out 就判 no
  const signedOut = parts.some(({ res }) => res && res.ok === true && res.body && res.body.status === 'signed-out')
  if (signedOut) {
    return { signedIn: 'no', detail: '', statusText: L(locale, 'statusSignedOut') }
  }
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
    loginHint: '',
    loginKind: def.loginKind || 'unknown',
    canCheckin: def.canCheckin === true,
    files: stateFilesOf(def),
    gateway: false,
    authKind: def.authKind || 'unknown',
  }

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
    return out  } catch (error) {
    // 理论上不会到这里（helper 全都不抛），但兜住
    out.loginHint = loginHintFor(def, loc)
    out.detail = errText(error)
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
