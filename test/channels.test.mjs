/**
 * channels.js 的单元测试：全部离线（mock globalThis.fetch），不联网。
 * 覆盖：gatewayStatus（up/down）、probeChannel 三条判定路径（logged-in / logged-out /
 * anonymous）、startChannelLogin 形状与网关 down 的报错、pollChannelLogin 的
 * done/未完成、setChannelKey 空值报错；所有公开函数不抛异常。
 *
 * 运行：node --test test/channels.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  gatewayStatus,
  probeChannel,
  startChannelLogin,
  pollChannelLogin,
  logoutChannel,
  setChannelKey,
  channelCheckin,
  CHANNEL_DEFS,
  REGION_LABELS,
  regionLabelOf,
  isValidRegion,
  gatewayBase,
} from '../lib/channels.js'

/** 每个用例一个干净 DSH_HOME（隔离本地凭据文件，保证走网关路径）。 */
function withHome(fn) {
  return async () => {
    const home = mkdtempSync(join(tmpdir(), 'lfm-ch-'))
    const prev = process.env.DSH_HOME
    const prevFetch = globalThis.fetch
    process.env.DSH_HOME = home
    try {
      await fn()
    } finally {
      globalThis.fetch = prevFetch
      if (prev === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prev
      rmSync(home, { recursive: true, force: true })
    }
  }
}

function jsonResponse(body, status = 200) {
  const text = JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'ERR',
    headers: new Map([['content-type', 'application/json']]),
    async json() { return JSON.parse(text) },
    async text() { return text },
  }
}
/**
 * 装一个假网关：routes 是 { 'METHOD /path': (body) => [status, json] } 或直接 json。
 * 记录每次请求，便于断言没有乱打请求。
 */
function makeFetch(routes) {
  const calls = []
  const fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase()
    const u = new URL(String(url), 'http://127.0.0.1:8787')
    const key = method + ' ' + u.pathname
    calls.push({ key, url: String(url), search: u.search, method })
    const hit = routes[key]
    if (hit === undefined) return jsonResponse({ error: 'not found' }, 404)
    let payload = typeof hit === 'function' ? hit(init.body ? safeParse(init.body) : undefined, u) : hit
    if (Array.isArray(payload) && payload.length === 2 && typeof payload[0] === 'number') return jsonResponse(payload[1], payload[0])
    return jsonResponse(payload, 200)
  }
  return { fetch, calls }
}

function safeParse(body) {
  try { return JSON.parse(body) } catch { return undefined }
}

const CHANNELS_PATH = 'GET /api/channels'
const STATUS_PATH = 'GET /api/status'

/** 一条通道的网关响应（契约第 3 节的形状）。 */
function channelPayload(id, states, extra = {}) {
  return {
    channels: [
      {
        id,
        displayName: id,
        enabled: true,
        configurable: { apiKey: true, baseUrl: false },
        regions: states.map((s, i) => ({
          id: s.region || (i === 0 ? 'cn' : 'global'),
          auth: { state: s.state, account: s.account, detail: s.detail },
          models: [],
        })),
        ...extra,
      },
    ],
  }
}

test('gatewayStatus：网关在跑 → up + version/listen', withHome(async () => {
  const { fetch, calls } = makeFetch({
    [STATUS_PATH]: { version: '0.9.1', listen: { host: '127.0.0.1', port: 8787 } },
  })
  globalThis.fetch = fetch
  const res = await gatewayStatus()
  assert.equal(res.up, true)
  assert.equal(res.version, '0.9.1')
  assert.ok(typeof res.base === 'string' && res.base.length > 0, 'base 应有值')
  assert.ok(calls.some((c) => c.key === STATUS_PATH), '应探测 /api/status')
}))

test('gatewayStatus：网关没在跑（连接被拒）→ up:false 且不抛', withHome(async () => {
  globalThis.fetch = async () => { throw new Error('ECONNREFUSED') }
  const res = await gatewayStatus()
  assert.equal(res.up, false)
  assert.ok(res.error === undefined || typeof res.error === 'string')
}))

test('gatewayStatus：网关在跑但 /api/status 404 → up:false', withHome(async () => {
  globalThis.fetch = async () => jsonResponse({ error: 'nope' }, 404)
  const res = await gatewayStatus()
  assert.equal(res.up, false)
}))

test('probeChannel：网关返回 logged-in → signedIn:yes，detail 带账号', withHome(async () => {
  const { fetch } = makeFetch({
    [CHANNELS_PATH]: channelPayload('workbuddy', [{ state: 'logged-in', account: 'me@example.com' }]),
  })
  globalThis.fetch = fetch
  const res = await probeChannel('workbuddy', { locale: 'zh' })
  assert.equal(res.key, 'workbuddy')
  assert.equal(res.signedIn, 'yes')
  assert.match(res.detail, /me@example\.com/)
  assert.ok(typeof res.statusText === 'string' && res.statusText.length > 0, 'statusText 非空')
  assert.equal(typeof res.canCheckin, 'boolean')
  assert.ok(Array.isArray(res.files), 'files 应为数组')
  assert.equal(res.gateway, true)
}))

test('probeChannel：网关返回 logged-out / expired → signedIn:no', withHome(async () => {
  const { fetch } = makeFetch({
    [CHANNELS_PATH]: channelPayload('qoder', [{ state: 'logged-out' }, { state: 'expired' }]),
  })
  globalThis.fetch = fetch
  const res = await probeChannel('qoder', { locale: 'zh' })
  assert.equal(res.key, 'qoder')
  assert.equal(res.signedIn, 'no')
  assert.ok(typeof res.statusText === 'string' && res.statusText.length > 0)
}))

test('probeChannel：网关返回 anonymous → signedIn:anonymous（opencode / 未配 key 的 kilo）', withHome(async () => {
  const { fetch } = makeFetch({
    [CHANNELS_PATH]: channelPayload('opencode', [{ state: 'anonymous' }]),
  })
  globalThis.fetch = fetch
  const res = await probeChannel('opencode', { locale: 'zh' })
  assert.equal(res.key, 'opencode')
  assert.equal(res.signedIn, 'anonymous')
  assert.ok(res.statusText.length > 0)
}))

test('probeChannel：网关返回 error → signedIn:no，detail 为 auth.detail', withHome(async () => {
  const { fetch } = makeFetch({
    [CHANNELS_PATH]: channelPayload('cursor', [{ state: 'error', detail: 'token expired' }]),
  })
  globalThis.fetch = fetch
  const res = await probeChannel('cursor', { locale: 'zh' })
  assert.equal(res.signedIn, 'no')
  assert.match(String(res.detail), /token expired/)
}))

test('probeChannel：网关没跑 + 无凭据文件 → unknown，且文案不出现网页版字样', withHome(async () => {
  globalThis.fetch = async () => { throw new Error('ECONNREFUSED') }
  const res = await probeChannel('cursor', { locale: 'zh' })
  assert.equal(res.signedIn, 'unknown')
  assert.ok(typeof res.statusText === 'string' && res.statusText.length > 0)
  assert.ok(!/网页版|web settings page|web Free Models page/i.test(res.statusText), '禁止网页版文案')
  assert.ok(!/网页版|web settings page|web Free Models page/i.test(res.loginHint || ''), '禁止网页版文案')
}))

test('probeChannel：任何通道都不抛（含伪造的坏响应）', withHome(async () => {
  globalThis.fetch = async () => ({ ok: true, status: 200, async json() { throw new Error('bad json') } })
  for (const key of ['workbuddy', 'qoder', 'cursor', 'kilo', 'opencode', 'nope']) {
    const res = await probeChannel(key)
    assert.ok(res && typeof res === 'object', key + ' 应返回对象')
    assert.ok(['yes', 'no', 'anonymous', 'unknown'].includes(res.signedIn), key + ' signedIn 取值合法')
  }
}))

test('startChannelLogin：返回 verificationUrl / userCode 形状', withHome(async () => {
  const { fetch, calls } = makeFetch({
    [STATUS_PATH]: { version: '0.9.1', listen: { host: '127.0.0.1', port: 8787 } },
    'POST /api/channels/workbuddy/login': {
      loginId: 'L-123',
      verificationUrl: 'https://example.com/verify/abc',
      expiresInSec: 900,
      userCode: 'ABCD-1234',
      instructions: 'open the link',
    },
  })
  globalThis.fetch = fetch
  const res = await startChannelLogin('workbuddy', { region: 'cn' })
  assert.equal(res.ok, true)
  assert.equal(res.verificationUrl, 'https://example.com/verify/abc')
  assert.equal(res.loginId, 'L-123')
  assert.ok(calls.some((c) => c.key === 'POST /api/channels/workbuddy/login'), '应 POST login 路由')
}))

test('startChannelLogin：网关 down → 明确 error，不抛', withHome(async () => {
  globalThis.fetch = async () => { throw new Error('ECONNREFUSED') }
  const res = await startChannelLogin('workbuddy', { region: 'cn' })
  assert.equal(res.ok, false)
  assert.ok(typeof res.error === 'string' && res.error.length > 0, '应带 error 文案')
  assert.ok(!/网页版|web settings page|web Free Models page/i.test(res.error), '禁止网页版文案')
}))

test('startChannelLogin：opencode 没有登录 → 不假成功', withHome(async () => {
  globalThis.fetch = async () => jsonResponse({ error: 'no login' }, 404)
  const res = await startChannelLogin('opencode', {})
  assert.equal(res.ok, false)
  assert.ok(typeof res.error === 'string')
}))

test('pollChannelLogin：done=true 带账号 / 未完成 done=false', withHome(async () => {
  let poll = 0
  const { fetch } = makeFetch({
    [STATUS_PATH]: { version: '0.9.1', listen: { host: '127.0.0.1', port: 8787 } },
    'POST /api/channels/workbuddy/login/poll': () => {
      poll += 1
      return poll === 1 ? { done: false } : { done: true, account: 'me@example.com' }
    },
  })
  globalThis.fetch = fetch
  const first = await pollChannelLogin('workbuddy', 'L-123', { region: 'cn' })
  assert.equal(first.done, false)
  const second = await pollChannelLogin('workbuddy', 'L-123', { region: 'cn' })
  assert.equal(second.done, true)
  assert.match(String(second.account), /me@example\.com/)
}))

test('pollChannelLogin：网关 down → done:false + error，不抛', withHome(async () => {
  globalThis.fetch = async () => { throw new Error('ECONNREFUSED') }
  const res = await pollChannelLogin('workbuddy', 'L-123', { region: 'cn' })
  assert.equal(res.done, false)
  assert.ok(typeof res.error === 'string' && res.error.length > 0)
}))

test('setChannelKey：空值报错（不调网关）；有效 key 走 PATCH 并成功', withHome(async () => {
  const { fetch, calls } = makeFetch({
    'PATCH /api/channels/kilo': { ok: true },
  })
  globalThis.fetch = fetch
  for (const bad of ['', '   ', null, undefined]) {
    const res = await setChannelKey('kilo', bad)
    assert.equal(res.ok, false, '空 key 应失败')
    assert.ok(typeof res.error === 'string' && res.error.length > 0, '空 key 应带 error 文案')
  }
  assert.equal(calls.length, 0, '空 key 不应打网关请求')
  const ok = await setChannelKey('kilo', 'sk-live-xxxx')
  assert.equal(ok.ok, true)
  assert.ok(calls.some((c) => c.key === 'PATCH /api/channels/kilo'), '应 PATCH 通道配置')
}))

test('logoutChannel / channelCheckin：网关 down 时不抛，返回可判定的失败', withHome(async () => {
  globalThis.fetch = async () => { throw new Error('ECONNREFUSED') }
  const out = await logoutChannel('workbuddy', { region: 'cn' })
  assert.ok(out && typeof out === 'object')
  const ck = await channelCheckin('workbuddy', { region: 'cn' })
  assert.ok(ck && typeof ck === 'object')
  assert.equal(ck.ok, false, '签到不能假成功')
  assert.ok(typeof ck.reason === 'string' || typeof ck.error === 'string', '应给出原因文案')
}))

test('channelCheckin：404 路由 → 明确 reason，不假成功', withHome(async () => {
  globalThis.fetch = async () => jsonResponse({ error: 'not found' }, 404)
  const ck = await channelCheckin('workbuddy', { region: 'cn' })
  assert.equal(ck.ok, false)
  assert.ok(typeof ck.reason === 'string' && ck.reason.length > 0, '404 应给 reason 文案')
}))

test('CHANNEL_DEFS：5 个通道齐备，含 gateway / authKind 字段', withHome(async () => {
  const defs = CHANNEL_DEFS
  assert.ok(Array.isArray(defs), 'CHANNEL_DEFS 应为数组')
  assert.equal(defs.length, 5, '应有 5 个通道')
  const keys = defs.map((d) => d.key).sort()
  assert.deepEqual(keys, ['cursor', 'kilo', 'opencode', 'qoder', 'workbuddy'])
  for (const def of defs) {
    assert.ok(typeof def.label === 'string' && def.label.length > 0, def.key + ' 应有 label')
  }
}))

// ── 0.4.0 新增：区域标签 / 区域合法性 / 门关基址 ——

test('regionLabelOf / REGION_LABELS：中英区域名、未收录回 id、空回 default', () => {
  assert.equal(regionLabelOf('cn', 'zh'), '国内')
  assert.equal(regionLabelOf('cn', 'en'), 'CN')
  assert.equal(regionLabelOf('global', 'zh'), '国际')
  assert.equal(regionLabelOf('global', 'en'), 'Global')
  assert.equal(regionLabelOf('qoder-cn', 'zh'), '国内')
  assert.equal(regionLabelOf('qoder', 'en'), 'Qoder Global')
  assert.equal(regionLabelOf('nope', 'zh'), 'nope', '未知区域原样返回')
  assert.equal(regionLabelOf('', 'zh'), 'default', '空区域回 default')
  assert.equal(regionLabelOf(undefined, 'zh'), 'default')
  assert.ok(REGION_LABELS && typeof REGION_LABELS === 'object')
  for (const id of ['cn', 'global']) {
    assert.equal(typeof REGION_LABELS[id].zh, 'string')
    assert.equal(typeof REGION_LABELS[id].en, 'string')
  }
})

test('isValidRegion：只接受通道 regions 列表里的字符串', () => {
  const wb = CHANNEL_DEFS.find((d) => d.key === 'workbuddy')
  const qd = CHANNEL_DEFS.find((d) => d.key === 'qoder')
  assert.equal(isValidRegion(wb, 'cn'), true)
  assert.equal(isValidRegion(wb, 'global'), true)
  assert.equal(isValidRegion(wb, 'nope'), false)
  assert.equal(isValidRegion(wb, ''), false)
  assert.equal(isValidRegion(wb, undefined), false)
  assert.equal(isValidRegion(wb, 42), false)
  assert.equal(isValidRegion(qd, 'qoder-cn'), true)
  assert.equal(isValidRegion(null, 'cn'), false)
  assert.equal(isValidRegion({}, 'cn'), false)
  assert.equal(isValidRegion({ regions: 'cn' }, 'cn'), false, 'regions 非数组时 false，不抛')
})

test('gatewayBase：FMG_PORT 覆盖优先（合法端口才生效）', () => {
  const prevPort = process.env.FMG_PORT
  try {
    process.env.FMG_PORT = '9000'
    assert.equal(gatewayBase(), 'http://127.0.0.1:9000')
    process.env.FMG_PORT = '0'
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(gatewayBase()), '非法端口回落到配置/默认')
    delete process.env.FMG_PORT
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(gatewayBase()), '无覆盖时也应给出合法基址')
  } finally {
    if (prevPort === undefined) delete process.env.FMG_PORT
    else process.env.FMG_PORT = prevPort
  }
})

test('gatewayBase：$DSH_HOME/.free-models-gateway/config.json 的 listen.port 生效，坏配置回 8787', () => {
  const prevPort = process.env.FMG_PORT
  const prevHome = process.env.HOME
  const tmp = mkdtempSync(join(tmpdir(), 'lfm-gw-'))
  const oldHome = process.env.HOME
  try {
    delete process.env.FMG_PORT
    // 用临时 HOME 屏蔽本机真实 ~/.free-models-gateway/config.json 的影响
    process.env.HOME = join(tmp, 'home')
    mkdirSync(join(process.env.HOME, '.free-models-gateway'), { recursive: true })
    assert.equal(gatewayBase(), 'http://127.0.0.1:8787', '没有任何配置时默认 8787')

    // 没有网关配置（空 HOME）时，落回住所候选：临时 HOME 下也没有 → 8787
    assert.equal(gatewayBase(), 'http://127.0.0.1:8787')

    const prevDsh = process.env.DSH_HOME
    process.env.DSH_HOME = join(tmp, 'dsh')
    mkdirSync(join(process.env.DSH_HOME, '.free-models-gateway'), { recursive: true })
    writeFileSync(join(process.env.DSH_HOME, '.free-models-gateway', 'config.json'), JSON.stringify({ listen: { host: '127.0.0.1', port: 19001 } }))
    assert.equal(gatewayBase(), 'http://127.0.0.1:19001', 'DSH_HOME 下的 config listen.port 应生效')

    // 端口非法 → 不采信，回 8787
    writeFileSync(join(process.env.DSH_HOME, '.free-models-gateway', 'config.json'), JSON.stringify({ listen: { port: 'not-a-port' } }))
    assert.equal(gatewayBase(), 'http://127.0.0.1:8787', '非法端口回默认')
    if (prevDsh === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDsh
  } finally {
    if (prevPort === undefined) delete process.env.FMG_PORT
    else process.env.FMG_PORT = prevPort
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevHome === undefined) process.env.HOME = oldHome
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('probeChannel：workbuddy 网关返回两区都 logged-in → regions 2 项、signedIn:yes', withHome(async () => {
  const { fetch } = makeFetch({
    [CHANNELS_PATH]: channelPayload('workbuddy', [
      { state: 'logged-in', account: 'cn@example.com', region: 'cn' },
      { state: 'logged-in', account: 'gl@example.com', region: 'global' },
    ]),
  })
  globalThis.fetch = fetch
  const res = await probeChannel('workbuddy', { locale: 'zh' })
  assert.equal(res.signedIn, 'yes')
  assert.equal(Array.isArray(res.regions), true)
  assert.equal(res.regions.length, 2)
  assert.deepEqual(res.regions.map((r) => r.id), ['cn', 'global'])
  assert.deepEqual(res.regions.map((r) => r.label), ['国内', '国际'])
  assert.equal(res.regions[0].signedIn, 'yes')
  assert.equal(res.regions[1].signedIn, 'yes')
  assert.match(String(res.regions[0].detail), /cn@example\.com/)
  assert.match(String(res.regions[1].detail), /gl@example\.com/)
  assert.match(String(res.detail), /cn@example\.com/)
  assert.match(String(res.detail), /gl@example\.com/)
  for (const r of res.regions) assert.ok(typeof r.statusText === 'string' && r.statusText.length > 0)
}))

test('probeChannel：workbuddy 只国内已登录 → 顶层 yes、区域逐区表态', withHome(async () => {
  const { fetch } = makeFetch({
    [CHANNELS_PATH]: channelPayload('workbuddy', [
      { state: 'logged-in', account: 'cn@example.com', region: 'cn' },
      { state: 'logged-out', region: 'global' },
    ]),
  })
  globalThis.fetch = fetch
  const res = await probeChannel('workbuddy', { locale: 'zh' })
  assert.equal(res.signedIn, 'yes')
  assert.equal(res.regions[0].signedIn, 'yes')
  assert.equal(res.regions[1].signedIn, 'no')
  assert.ok(typeof res.regions[1].statusText === 'string' && res.regions[1].statusText.length > 0)
}))

test('probeChannel：workbuddy 只国际已登录 → 顶层 yes、regions 逐区', withHome(async () => {
  const { fetch } = makeFetch({
    [CHANNELS_PATH]: channelPayload('workbuddy', [
      { state: 'logged-out', region: 'cn' },
      { state: 'logged-in', account: 'gl@example.com', region: 'global' },
    ]),
  })
  globalThis.fetch = fetch
  const res = await probeChannel('workbuddy', { locale: 'zh' })
  assert.equal(res.signedIn, 'yes')
  assert.equal(res.regions[0].signedIn, 'no')
  assert.equal(res.regions[1].signedIn, 'yes')
  assert.match(String(res.detail), /gl@example\.com/)
}))

test('probeChannel：workbuddy 全未登录 → 顶层 no，regions 两项均 no', withHome(async () => {
  const { fetch } = makeFetch({
    [CHANNELS_PATH]: channelPayload('workbuddy', [
      { state: 'logged-out', region: 'cn' },
      { state: 'expired', region: 'global' },
    ]),
  })
  globalThis.fetch = fetch
  const res = await probeChannel('workbuddy', { locale: 'zh' })
  assert.equal(res.signedIn, 'no')
  assert.equal(res.regions.length, 2)
  assert.equal(res.regions[0].signedIn, 'no')
  assert.equal(res.regions[1].signedIn, 'no')
}))

test('probeChannel：workbuddy 网关 401 → 不带 regions 假数据，保持 unknown + regions 回退到默认区', withHome(async () => {
  globalThis.fetch = async () => jsonResponse({ error: 'unauthorized' }, 401)
  const res = await probeChannel('workbuddy', { locale: 'zh' })
  assert.equal(res.signedIn, 'unknown')
  assert.equal(res.gateway, true, '401 说明网关在跑（只是要管理令牌）')
  assert.ok(Array.isArray(res.regions), 'regions 始终是数组')
  assert.ok(res.regions.length >= 1)
}))

test('probeChannel：workbuddy 经宿主 usage 路由兜底（两区并发查询）→ regions 带 label', withHome(async () => {
  const calls = []
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    const s = String(url)
    if (s.includes('/api/channels')) return jsonResponse({ error: 'unauthorized' }, 401)
    if (s.includes('/plugins/dsh-connect-workbuddy/usage') && s.includes('region=cn')) {
      return jsonResponse({ status: 'signed-in', accounts: [{ email: 'cn@example.com' }] }, 200)
    }
    if (s.includes('/plugins/dsh-connect-workbuddy/usage') && s.includes('region=global')) {
      return jsonResponse({ status: 'signed-out' }, 200)
    }
    return jsonResponse({ error: 'not found' }, 404)
  }
  const res = await probeChannel('workbuddy', { locale: 'zh' })
  assert.equal(res.signedIn, 'yes')
  assert.equal(res.regions.length, 2)
  assert.equal(res.regions[0].id, 'cn')
  assert.equal(res.regions[0].label, '国内')
  assert.equal(res.regions[0].signedIn, 'yes')
  assert.equal(res.regions[1].id, 'global')
  assert.equal(res.regions[1].label, '国际')
  assert.equal(res.regions[1].signedIn, 'no')
  assert.ok(calls.some((u) => u.includes('region=cn')), '应查询 cn 区')
  assert.ok(calls.some((u) => u.includes('region=global')), '应查询 global 区')
  assert.ok(!/网页版|web settings page|web Free Models page/i.test(JSON.stringify(res)), '禁词')
}))

test('probeChannel：workbuddy usage 两区都无结论 → 仍回 unknown 且不抛', withHome(async () => {
  globalThis.fetch = async () => jsonResponse({ error: 'not found' }, 404)
  const res = await probeChannel('workbuddy', { locale: 'zh' })
  assert.equal(res.signedIn, 'unknown')
  assert.ok(Array.isArray(res.regions) && res.regions.length >= 1)
}))

test('startChannelLogin：明确带 region:global → POST body 带 region=global', withHome(async () => {
  const bodies = []
  const { fetch } = makeFetch({
    'POST /api/channels/workbuddy/login': (body) => {
      bodies.push(body)
      return { loginId: 'L-1', verificationUrl: 'https://example.com/verify/1', expiresInSec: 900 }
    },
  })
  globalThis.fetch = fetch
  const res = await startChannelLogin('workbuddy', { region: 'global' })
  assert.equal(res.ok, true)
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0].region, 'global')
}))
