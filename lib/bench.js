/**
 * 插件侧的 TPS 测速（不依赖套件的 HTTP 路由）。
 *
 * 为什么要有这一份：
 *   - 套件把测速挂在 `POST /plugins/dsh-free-models-suite/tps/bench`，而 DSH Go 宿主对
 *     无 owner 认证的 HTTP 请求一律 401，所以插件里点「开始测速」永远失败；
 *   - 这里改为在引擎进程内直接调 `ctx.llm.stream()`（与套件 host/tps.js 完全相同的
 *     请求形状与 TPS 口径），把结果写进同一份台账 `$DSH_HOME/.dsh-free-models-tps.json`。
 *
 * 口径与套件一致（见 host/tps.js）：
 *   - 固定 100 个英文词的提示词，maxTokens 128；
 *   - 只统计 text-delta 的字符数，reasoning / tool 参数不计；
 *   - usage 给的 outputTokens 只在可信区间内采用，否则按 chars/4 估算；
 *   - tps = outTokens / max(ms, 1) * 1000，保留 1 位小数；
 *   - 一个 text-delta 都没收到 → 记为失败（不覆盖已有 tps）。
 *
 * 台账的读写与套件共用一份文件，写入是「读-改-写 + 原子 rename」，不会丢别的模型的记录。
 */
import { readFile, rename, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const BENCH_PROMPT = 'Reply with exactly 100 short English words about the ocean. No preamble, no headings, plain prose only.'
export const BENCH_MAX_TOKENS = 128
const DEFAULT_TIMEOUT_MS = 45_000
const DEFAULT_CONCURRENCY = 3
const MAX_CONCURRENCY = 8
/** 只按这几个键把结果写回台账；其它字段（version 等）保持原样。 */
const LEDGER_NAME = '.dsh-free-models-tps.json'

import { sleep } from './util.js'

function describeError(error) {
  if (error instanceof Error) return error.message
  if (error !== null && typeof error === 'object') {
    const message = typeof error.message === 'string' ? error.message : ''
    const code = typeof error.code === 'string' ? error.code : ''
    if (message !== '' && code !== '') return code + ': ' + message
    if (message !== '') return message
    if (code !== '') return code
    try {
      const text = JSON.stringify(error)
      if (typeof text === 'string' && text !== '' && text !== '{}') return text
    } catch {}
  }
  return String(error)
}

/** tps = outTokens / max(ms,1) * 1000，保留 1 位小数（与 host/tps.js computeTps 同口径）。 */
export function computeTps(outTokens, ms) {
  return Math.round(((outTokens / Math.max(ms, 1)) * 1000) * 10) / 10
}

/**
 * 把一次测量的首字到结束的计时换算成 outTokens / ms。
 * 与 host/tps.js 的 finishMeasurement 同口径（可信区间 + 字符估算回退）。
 */
export function finishMeasurement(t0, t1, chars, usageTokens, sawText) {
  if (t0 === 0 || !sawText) throw new Error('no text output (empty response)')
  const ms = Math.max(0, Math.round(t1 - t0))
  const estimated = Math.max(1, Math.round(chars / 4))
  const trustCeiling = Math.max(16, Math.ceil(chars / 4) * 4)
  const usageTrusted = typeof usageTokens === 'number' && Number.isFinite(usageTokens)
    && usageTokens >= 1 && usageTokens <= trustCeiling
  const outTokens = usageTrusted ? usageTokens : estimated
  return { outTokens, ms }
}

/** 读台账（坏文件/不存在 → 空台账，绝不抛）。 */
export async function readLedger(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    const models = parsed && typeof parsed === 'object' && parsed.models && typeof parsed.models === 'object' && !Array.isArray(parsed.models)
      ? parsed.models
      : {}
    return { parsed, models }
  } catch {
    return { parsed: null, models: {} }
  }
}

/** 原子写台账：tmp 文件 + rename；目录不存在就先建。 */
export async function writeLedger(file, parsed, models) {
  const next = Object.assign({}, parsed && typeof parsed === 'object' ? parsed : {}, { version: (parsed && parsed.version) || 1, models })
  await mkdir(dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now().toString(36)
  await writeFile(tmp, JSON.stringify(next, null, 2), 'utf8')
  await rename(tmp, file)
}

/** 同一个进程内对同一份台账文件的写操作串行化（并发测速时读-改-写不互相覆盖）。 */
const ledgerLocks = new Map()
function withLedgerLock(file, run) {
  const prev = ledgerLocks.get(file) || Promise.resolve()
  const next = prev.then(run, run)
  ledgerLocks.set(file, next.catch(() => {}))
  return next
}

/** 给台账加/改一条记录（重新读文件 + 进程内串行，避免覆盖别人刚写的）。 */
export function recordEntry(file, ref, entry) {
  return withLedgerLock(file, async () => {
    const { parsed, models } = await readLedger(file)
    models[ref] = entry
    await writeLedger(file, parsed, models)
  })
}

/** 清空台账（保留其它字段），返回清掉的条数。 */
export function clearLedger(file) {
  return withLedgerLock(file, async () => {
    const { parsed, models } = await readLedger(file)
    const cleared = Object.keys(models).length
    await writeLedger(file, parsed, {})
    return cleared
  })
}

/**
 * 测一个 `provider/model`。不抛：失败也写台账（带 error），返回是否测成。
 * @param {string} ref
 * @param {{ llm: any, file: string, timeoutMs?: number, logger?: any }} ctx
 */
export async function benchOne(ref, { llm, file, timeoutMs = DEFAULT_TIMEOUT_MS, logger }) {
  const slash = ref.indexOf('/')
  const provider = slash > 0 ? ref.slice(0, slash) : ''
  const model = slash > 0 ? ref.slice(slash + 1) : ''
  const at = Date.now()
  if (provider === '' || model === '') {
    await recordEntry(file, ref, { tps: 0, outTokens: 0, ms: 0, at, error: 'invalid ref: ' + ref })
    return false
  }
  try {
    const { outTokens, ms } = await measureOnce(llm, provider, model, timeoutMs)
    await recordEntry(file, ref, { tps: computeTps(outTokens, ms), outTokens, ms, at: Date.now(), error: null })
    return true
  } catch (error) {
    try {
      await recordEntry(file, ref, { tps: 0, outTokens: 0, ms: 0, at: Date.now(), error: describeError(error) })
    } catch (writeError) {
      logger?.warn?.('local-free-models-dsh-go: 写测速台账失败', writeError)
    }
    return false
  }
}

/** 判断一个错误像不像「messages 内容形状不合法」（同 host/tps.js）。 */
function looksLikeShapeError(error) {
  if (error?.name === 'TypeError' || error?.name === 'ZodError') return true
  const message = describeError(error).toLowerCase()
  return /content|messages|schema|invalid|expected|validation|parse/.test(message)
}

/** 消费一次 llm.stream() 并计时（口径同 host/tps.js collectStream）。 */
async function collectStream(llm, options) {
  let t0 = 0
  let chars = 0
  let usageTokens = 0
  let sawAnyChunk = false
  let sawText = false
  let iterator
  try {
    iterator = llm.stream(options)
  } catch (error) {
    const shaped = new Error(describeError(error))
    shaped.retryWithBlocks = !sawAnyChunk && looksLikeShapeError(error)
    throw shaped
  }
  if (iterator === undefined || iterator === null) throw new Error('llm.stream returned nothing')
  try {
    for await (const chunk of iterator) {
      sawAnyChunk = true
      const type = chunk?.type
      if (type === 'text-delta') {
        if (t0 === 0) t0 = Date.now()
        const text = typeof chunk.text === 'string' ? chunk.text : ''
        chars += text.length
        if (text.length > 0) sawText = true
        continue
      }
      if (type === 'usage') {
        const tokens = chunk?.usage?.outputTokens ?? chunk?.outputTokens
        if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) usageTokens = tokens
        continue
      }
      if (type === 'finish') {
        const kind = chunk?.reason?.kind
        if (kind === 'error' || kind === 'aborted') {
          const failure = chunk?.reason?.failure ?? chunk?.reason?.error ?? chunk?.reason?.message
          throw new Error(kind === 'aborted' ? 'request aborted' : describeError(failure ?? 'finish reason: error'))
        }
        return finishMeasurement(t0, Date.now(), chars, usageTokens, sawText)
      }
    }
  } catch (error) {
    const shaped = new Error(describeError(error))
    shaped.retryWithBlocks = !sawAnyChunk && looksLikeShapeError(error)
    throw shaped
  }
  return finishMeasurement(t0, Date.now(), chars, usageTokens, sawText)
}

/** 发一次真实请求并计时（口径同 host/tps.js measureOnce：块形态在前，字符串形态兜底）。 */
async function measureOnce(llm, provider, model, timeoutMs) {
  if (llm === undefined || llm === null || typeof llm.stream !== 'function') {
    throw new Error('llm.stream is not available')
  }
  const shapes = [
    [{ role: 'user', content: [{ type: 'text', text: BENCH_PROMPT }] }],
    [{ role: 'user', content: BENCH_PROMPT }],
  ]
  let lastError
  for (const [index, messages] of shapes.entries()) {
    const options = {
      provider,
      model,
      messages,
      maxTokens: BENCH_MAX_TOKENS,
      temperature: 0,
      signal: AbortSignal.timeout(timeoutMs),
    }
    try {
      return await collectStream(llm, options)
    } catch (error) {
      lastError = error
      const retryable = index === 0 && error?.retryWithBlocks === true
      if (!retryable) throw error
    }
  }
  throw lastError
}

/**
 * 跑一批 refs（共享游标并发池，与套件 runPool 同策略）。
 * @param {string[]} refs
 * @param {{ llm: any, file: string, timeoutMs?: number, concurrency?: number, logger?: any, onProgress?: (done: number, total: number, ref: string, ok: boolean) => void }} opts
 * @returns {Promise<{ total: number, done: number, failed: number, refs: string[] }>}
 */
export async function runPool(refs, opts) {
  const { llm, file, timeoutMs = DEFAULT_TIMEOUT_MS, logger, onProgress } = opts
  const concurrency = Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(opts.concurrency || DEFAULT_CONCURRENCY)))
  let cursor = 0
  let done = 0
  let failed = 0
  const width = Math.min(concurrency, refs.length)
  const workers = []
  for (let i = 0; i < width; i += 1) {
    workers.push((async () => {
      while (cursor < refs.length) {
        const ref = refs[cursor]
        cursor += 1
        const ok = await benchOne(ref, { llm, file, timeoutMs, logger })
        done += 1
        if (!ok) failed += 1
        try { onProgress?.(done, refs.length, ref, ok) } catch {}
      }
    })())
  }
  await Promise.all(workers)
  return { total: refs.length, done, failed, refs }
}

export { DEFAULT_TIMEOUT_MS, DEFAULT_CONCURRENCY, MAX_CONCURRENCY, LEDGER_NAME, sleep }
