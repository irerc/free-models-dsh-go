/**
 * 共享工具：DSH_HOME 解析、locale 文案、DSH 桥同源调用（带优雅降级）。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

export function dshHome() {
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  return configured.length > 0 ? configured : join(homedir(), '.dsh')
}

/** 把一组 { zh, en } 字典合成 t(locale, key, vars)。 */
export function makeTranslator(zh, en) {
  return (locale, key, vars) => {
    const dict = String(locale || '').startsWith('en') ? en : zh
    let s = dict[key] !== undefined ? dict[key] : (zh[key] !== undefined ? zh[key] : key)
    if (vars) for (const k of Object.keys(vars)) s = s.replace('{' + k + '}', String(vars[k]))
    return s
  }
}

/** 引擎进程内服务（llm / configEditor / webServer 等）软取。 */
export function getService(ctx, name) {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const got = ctx.get(name)
      if (got !== undefined && got !== null) return got
    }
  } catch {}
  try {
    const direct = ctx[name]
    if (direct !== undefined && direct !== null) return direct
  } catch {}
  return undefined
}

/**
 * 调 DSH Go 宿主上的 HTTP 路由（`/plugins/...`）。
 * 宿主对无 owner 认证的请求返回 401 → 这里返回 { ok:false, status:401 }，
 * 调用方据此降级（显示「DSH Go 里不可用」而不是崩溃）。
 * 也试环回兜底端口 3080。
 *
 * 每个请求都在 `finally` 里 `clearTimeout` 并摘掉外部 signal 监听。
 * 注意：定时器不能 `unref()`——请求进行中它是唯一等的东西，unref 会让
 * 事件循环空转时进程直接退出（Node 报 unsettled top-level await），
 * 请求就再也拿不到结果。清理由 finally 保证，不会遗留挂起的定时器。
 */
export async function hostJson(path, { method = 'GET', body, signal, timeoutMs = 3000 } = {}) {
  const bases = ['', 'http://127.0.0.1:3080']
  const init = { method }
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' }
    init.body = typeof body === 'string' ? body : JSON.stringify(body)
  }
  const budget = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 3000
  let lastErr
  for (const base of bases) {
    if (signal && signal.aborted) { lastErr = abortError(signal); break }
    const ac = new AbortController()
    let onAbort = null
    let timer = null
    try {
      timer = setTimeout(() => ac.abort(), budget)
      if (signal) {
        onAbort = () => ac.abort()
        signal.addEventListener('abort', onAbort, { once: true })
      }
      const res = await fetch(base + path, { ...init, signal: ac.signal })
      let json = null
      try { json = await res.json() } catch {}
      return { ok: res.ok, status: res.status, body: json }
    } catch (error) {
      lastErr = error
    } finally {
      if (timer) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }
  }
  return { ok: false, status: 0, body: null, error: lastErr && lastErr.message ? lastErr.message : String(lastErr) }
}

function abortError(signal) {
  const reason = signal && signal.reason
  if (reason instanceof Error) return reason
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

/** 把任意错误变成一行可读文本。 */
export function errText(error) {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object') {
    const m = typeof error.message === 'string' ? error.message : ''
    const c = typeof error.code === 'string' ? error.code : ''
    if (m && c) return c + ': ' + m
    if (m) return m
    if (c) return c
    try { const j = JSON.stringify(error); if (j && j !== '{}') return j } catch {}
  }
  return String(error)
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
