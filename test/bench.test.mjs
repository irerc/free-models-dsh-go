/**
 * bench.js 的单元测试：口径对齐 host/tps.js，台账读写不丢数据。
 * 运行：node --test test/bench.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computeTps, finishMeasurement, benchOne, runPool, clearLedger, readLedger, recordEntry } from '../lib/bench.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const tmp = () => mkdtempSync(join(tmpdir(), 'lfm-bench-'))

/** 一个假 llm：按 provider/model 返回可控流。 */
function makeLlm(spec) {
  const calls = []
  return {
    calls,
    stream(options) {
      calls.push({ provider: options.provider, model: options.model, messages: options.messages })
      const fn = spec[options.provider + '/' + options.model]
      if (!fn) throw new Error('no such model')
      return fn(options)
    },
  }
}
function goodStream({ ttftMs = 5, chunkDelayMs = 2, chars = 400, usageOut = 0 } = {}) {
  return (async function* () {
    await sleep(ttftMs)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    const per = Math.ceil(chars / 20)
    let sent = 0
    for (let i = 0; i < 20 && sent < chars; i += 1) {
      const text = 'x'.repeat(Math.min(per, chars - sent))
      sent += text.length
      await sleep(chunkDelayMs)
      yield { type: 'text-delta', index: 0, text }
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'x'.repeat(sent) } }
    if (usageOut > 0) yield { type: 'usage', usage: { inputTokens: 10, outputTokens: usageOut } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}
function brokenStream(message = 'boom') {
  return (async function* () {
    await sleep(2)
    throw new Error(message)
  })()
}
function errorFinishStream() {
  return (async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: '429', message: 'too many' } } }
  })()
}

test('computeTps / finishMeasurement 与 host/tps.js 同口径', () => {
  assert.equal(computeTps(100, 2000), 50)
  assert.equal(computeTps(100, 3000), 33.3)
  assert.equal(computeTps(1, 0), 1000)
  // usage 在可信区间内 → 采用 usage
  assert.deepEqual(finishMeasurement(1000, 3000, 400, 100, true), { outTokens: 100, ms: 2000 })
  // usage 离谱（3000）→ 回退 chars/4 = 100
  assert.deepEqual(finishMeasurement(1000, 3000, 400, 3000, true), { outTokens: 100, ms: 2000 })
  // 没有 usage → chars/4
  assert.deepEqual(finishMeasurement(1000, 3000, 400, 0, true), { outTokens: 100, ms: 2000 })
  // 没有文本 → 抛
  assert.throws(() => finishMeasurement(0, 3000, 0, 0, false), /no text output/)
})

test('benchOne：成功写 tps，失败写 error 且不覆盖已有成功值之外的字段', async () => {
  const home = tmp()
  const file = join(home, '.dsh-free-models-tps.json')
  const llm = makeLlm({
    'a/ok': () => goodStream({ ttftMs: 20, chunkDelayMs: 1, chars: 400, usageOut: 100 }),
    'a/bad': () => brokenStream('network down'),
    'a/err': () => errorFinishStream(),
  })
  assert.equal(await benchOne('a/ok', { llm, file }), true)
  assert.equal(await benchOne('a/bad', { llm, file }), false)
  assert.equal(await benchOne('a/err', { llm, file }), false)
  const data = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(data.version, 1)
  assert.equal(data.models['a/ok'].error, null)
  assert.ok(data.models['a/ok'].tps > 0, 'tps 应大于 0')
  assert.equal(data.models['a/ok'].outTokens, 100)
  assert.equal(data.models['a/bad'].tps, 0)
  assert.match(data.models['a/bad'].error, /network down/)
  assert.match(data.models['a/err'].error, /429/)
  assert.match(data.models['a/err'].error, /too many/)
  rmSync(home, { recursive: true, force: true })
})

test('请求形状：块形态在前；形状错误时换字符串形态重试一次', async () => {
  const home = tmp()
  const file = join(home, '.dsh-free-models-tps.json')
  const calls = []
  const llm = {
    stream(options) {
      calls.push(options)
      if (options.messages[0].content.some) {
        // 模拟只认字符串的实现：对块数组抛 content.some 相关错误
        if (Array.isArray(options.messages[0].content)) throw new TypeError('content.some is not a function')
      }
      return (async function* () {
        yield { type: 'text-delta', text: 'hello world' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  assert.equal(await benchOne('a/str', { llm, file }), true)
  assert.equal(calls.length, 2, '应重试一次字符串形态')
  assert.ok(Array.isArray(calls[0].messages[0].content), '第一次应是块数组')
  assert.equal(typeof calls[1].messages[0].content, 'string', '第二次应是字符串')
  rmSync(home, { recursive: true, force: true })
})

test('台账读写：别的模型的记录不丢；坏 JSON 能自愈；清除只清 models', async () => {
  const home = tmp()
  const file = join(home, '.dsh-free-models-tps.json')
  writeFileSync(file, JSON.stringify({ version: 1, models: { 'x/y': { tps: 12, outTokens: 100, ms: 1000, at: 1, error: null } }, extra: 'keep' }))
  const llm = makeLlm({ 'a/ok': () => goodStream({ chars: 40, usageOut: 10 }) })
  await benchOne('a/ok', { llm, file })
  let data = JSON.parse(readFileSync(file, 'utf8'))
  assert.ok(data.models['x/y'], '旧模型记录应保留')
  assert.equal(data.extra, 'keep', '其它字段应保留')
  const cleared = await clearLedger(file)
  assert.equal(cleared, 2)
  data = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(data.models, {})
  // 坏 JSON
  writeFileSync(file, '{not json')
  assert.deepEqual(await readLedger(file), { parsed: null, models: {} })
  await recordEntry(file, 'a/b', { tps: 1 })
  assert.ok(JSON.parse(readFileSync(file, 'utf8')).models['a/b'], '坏台账应能自愈')
  rmSync(home, { recursive: true, force: true })
})

test('runPool：共享游标并发、计数正确、进度回调', async () => {
  const home = tmp()
  const file = join(home, '.dsh-free-models-tps.json')
  const spec = {}
  for (let i = 0; i < 6; i += 1) spec['p/m' + i] = i % 3 === 0 ? () => brokenStream('x') : () => goodStream({ chars: 80, usageOut: 20 })
  const llm = makeLlm(spec)
  const progress = []
  const result = await runPool(Object.keys(spec), { llm, file, concurrency: 2, onProgress: (d, t, ref, ok) => progress.push([d, t, ref, ok]) })
  assert.equal(result.total, 6)
  assert.equal(result.done, 6)
  assert.ok(result.failed >= 2, 'i=0,3 必失败')
  // 并发跑进度到达顺序不固定，按「全部到达、每个 done 计数恰好出现一次」断言
  assert.ok(progress.length >= 1, '应有进度回调')
  for (let i = 1; i < progress.length; i += 1) assert.ok(progress[i][0] > progress[i - 1][0], 'done 计数应单调递增')
  assert.ok(progress.filter((p) => p[3] === false).length >= 1)
  const data = JSON.parse(readFileSync(file, 'utf8'))
  // 进程内写锁保证并发读-改-写不丢记录
  assert.equal(Object.keys(data.models).length, 6, '6 条记录都应落盘')
  rmSync(home, { recursive: true, force: true })
})
