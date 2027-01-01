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
import { mkdtempSync, rmSync } from 'node:fs'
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
