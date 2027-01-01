/**
 * 设置条目（settings.items）的数据函数：
 *   - auto：All Auto 轮换 + 冷却（读 profile 里 free-all-auto 行的 config）
 *   - routing：兜底路由（free-fallback）状态
 *   - channels：WorkBuddy / Qoder / Cursor / Kilo / OpenCode 的登录态摘要
 * 只读，不写任何配置。
 */
import { getService } from './util.js'
import { probeChannel, CHANNEL_DEFS } from './channels.js'

const ALL_AUTO_ROW_ID = 'free-all-auto'
const FALLBACK_ROW_ID = 'free-fallback'

function configEditorOf(ctx) {
  const editor = getService(ctx, 'configEditor')
  return editor && typeof editor.entries === 'function' ? editor : undefined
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

/** All Auto 行：enabled / proxiedOnly / rotate / 冷却；返回一组 settings 状态的覆盖值。 */
export function autoSettingsData(ctx) {
  const editor = configEditorOf(ctx)
  if (!editor) return {}
  const cfg = rowConfig(editor, ALL_AUTO_ROW_ID)
  if (!cfg || typeof cfg !== 'object') return { enabled: { subtitle: '未配置 All Auto' } }
  const candidates = Array.isArray(cfg.candidates) ? cfg.candidates : []
  const enabled = cfg.enabled !== false
  const proxied = cfg.proxiedOnly !== false
  const rotate = cfg.rotate !== false
  const stallMs = Number(cfg.stallTimeoutMs)
  const out = {
    enabled: {
      checked: enabled,
      subtitle: '候选 ' + candidates.length + ' 个 · ' + (rotate ? '轮换' : '固定') + (proxied ? ' · 仅反代' : ''),
    },
    proxiedOnly: { checked: proxied },
    rotate: { checked: rotate },
  }
  if (Number.isFinite(stallMs) && stallMs > 0) {
    out.stall = { value: stallMs >= 60000 ? String(Math.round(stallMs / 60000)) + ' 分钟' : String(Math.round(stallMs / 1000)) + ' 秒' }
  }
  return out
}

/** 兜底路由：开启状态 + 来源 + 目标链长度。 */
export function routingSettingsData(ctx) {
  const editor = configEditorOf(ctx)
  if (!editor) return { enabled: { checked: false, subtitle: '未读取到配置' } }
  const cfg = rowConfig(editor, FALLBACK_ROW_ID)
  if (!cfg || typeof cfg !== 'object') return { enabled: { checked: false, subtitle: '未配置兜底路由' } }
  const from = Array.isArray(cfg.from) ? cfg.from : []
  const targets = Array.isArray(cfg.targets) ? cfg.targets : []
  return {
    enabled: { checked: cfg.enabled !== false, subtitle: '来源 ' + from.length + ' · 目标链 ' + targets.length + ' · 最多 ' + (cfg.maxAttempts || '默认') + ' 次' },
  }
}

/** 通道摘要：5 个通道并发探测，结果缓存 15 秒（设置页会被反复重绘）。 */
const CHANNELS_CACHE_MS = 15_000
/**
 * 单次探测的兜底预算（ms）：正常走 probeChannel 自己的 800ms 短超时；
 * 只有 probeChannel 理论上卡住（例如被替换成永不 resolve 的实现）时，
 * 才由这层兜底放行，避免设置页打不开。取值必须大于 probeChannel 的单次超时，
 * 否则会把真实的「已登录」判定切掉。
 */
const CHANNELS_PROBE_BUDGET_MS = 2500
let channelsCache = { at: 0, out: null }

function cloneChannels(out) {
  const copy = {}
  for (const key of Object.keys(out || {})) copy[key] = { ...out[key] }
  return copy
}

/** 把 probeChannel 的结果压成 settings 条目的一行（subtitle ≤ 40 字）。 */
function channelRow(p) {
  const signedIn = p && p.signedIn
  const fallback = signedIn === 'yes' ? '已登录' : signedIn === 'no' ? '未登录' : '未知'
  const raw = p && typeof p.statusText === 'string' && p.statusText.length > 0 ? p.statusText : fallback
  return { checked: signedIn === 'yes', subtitle: raw.slice(0, 40) }
}

/** 给一次探测装兜底预算：到点就 resolve 成降级行，绝不让设置页被网络卡死。 */
function withBudget(promise, budgetMs) {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve({ checked: false, subtitle: '检测超时' })
    }, budgetMs)
    // 不 unref：等待期间它是唯一的计时来源，unref 会让事件循环空转时进程直接退出
    // （Node 报 unsettled top-level await），这个 promise 就永远结算不了。
    Promise.resolve(promise).then(
      (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value) } },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const message = error && error.message ? error.message : String(error)
        resolve({ checked: false, subtitle: String(message).slice(0, 40) })
      },
    )
  })
}

/** 单个通道探测：永不抛（probeChannel 自己也不抛，双保险）且受兜底预算约束。 */
function probeOne(key, signal) {
  const run = (async () => channelRow(await probeChannel(key, { signal })))().catch((error) => {
    const message = error && error.message ? error.message : String(error)
    return { checked: false, subtitle: String(message).slice(0, 40) }
  })
  return withBudget(run, CHANNELS_PROBE_BUDGET_MS)
}

export async function channelsSettingsData(ctx, { signal } = {}) {
  const now = Date.now()
  if (channelsCache.out && now - channelsCache.at < CHANNELS_CACHE_MS) {
    return cloneChannels(channelsCache.out)
  }
  if (signal && signal.aborted) return {}
  const defs = Array.isArray(CHANNEL_DEFS) ? CHANNEL_DEFS : []
  // 5 个通道一起探（probeChannel 内部是短超时 + 并发），外加统一 2500ms 兜底预算。
  const rows = await Promise.all(defs.map((def) => probeOne(def.key, signal)))
  const out = {}
  for (let i = 0; i < defs.length; i += 1) out[defs[i].key] = rows[i]
  channelsCache = { at: Date.now(), out }
  return cloneChannels(out)
}

/** 清掉通道摘要缓存（测试/手动刷新用）。 */
export function resetChannelsSettingsCache() {
  channelsCache = { at: 0, out: null }
}
