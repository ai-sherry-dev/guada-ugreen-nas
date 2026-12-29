/**
 * 插件配置的默认值与归一化。
 *
 * 配置存在宿主设置组 `plugin:ugreen-nas`（明文 KV，不含令牌）；令牌另存
 * 加密文件，见 lib/store.js。归一化对任何脏值都产出合法配置：坏掉的地址
 * 或白名单只降级，不让插件加载失败（否则设置页都打不开）。
 */

const { normalizeAllowedRoots } = require('./paths.js')

/** 首次配置时设置页预填的地址；不改写已保存的值。 */
const SUGGESTED_ENDPOINT = 'https://192.168.3.245:9443'

const CONFIRM_SCOPES = ['each', 'tool', 'session']

const DEFAULTS = {
  endpoint: '',
  mode: 'readonly',
  accessLevel: 'admin',
  confirmMode: 'ask',
  confirmScope: 'tool',
  // 与上游一致：默认空数组 = 不额外限制（令牌权限内的全部文件都可访问），
  // 需要收窄时由用户在设置页按行填写绝对路径。
  allowedRoots: [],
  timeoutMs: 15000,
  rejectUnauthorized: false,
}

const resolveConfirmScope = (value) => (CONFIRM_SCOPES.includes(value) ? value : 'tool')

/**
 * @param {Record<string, any>} raw 设置组里的原始值
 * @param {string} token 从加密存储里取出的访问令牌（不在设置组里）
 */
function normalizeConfig(raw, token = '') {
  const value = raw && typeof raw === 'object' ? raw : {}
  const text = (key) => String(value[key] ?? '').trim()

  let allowedRoots = DEFAULTS.allowedRoots
  try {
    // 只有用户显式写过 allowedRoots 才覆盖默认值；显式空数组 = 主动取消白名单限制。
    if (value.allowedRoots !== undefined) {
      allowedRoots = normalizeAllowedRoots(value.allowedRoots)
    }
  } catch {
    allowedRoots = DEFAULTS.allowedRoots
  }

  const timeout = Number(value.timeoutMs)
  return {
    endpoint: text('endpoint'),
    accessToken: String(token || '').trim(),
    mode: value.mode === 'full' ? 'full' : 'readonly',
    accessLevel: value.accessLevel === 'user' ? 'user' : 'admin',
    confirmMode: value.confirmMode === 'off' ? 'off' : 'ask',
    confirmScope: resolveConfirmScope(value.confirmScope),
    allowedRoots,
    timeoutMs: Number.isFinite(timeout) && timeout >= 1000 ? Math.round(timeout) : DEFAULTS.timeoutMs,
    rejectUnauthorized: value.rejectUnauthorized === undefined
      ? DEFAULTS.rejectUnauthorized
      : Boolean(value.rejectUnauthorized),
  }
}

/** 只保留可持久化的配置字段；令牌永远走加密存储，不进这里。 */
function pickStorable(patch = {}) {
  const out = {}
  for (const key of ['endpoint', 'mode', 'accessLevel', 'confirmMode', 'confirmScope', 'allowedRoots', 'timeoutMs', 'rejectUnauthorized']) {
    if (patch[key] !== undefined) out[key] = patch[key]
  }
  return out
}

module.exports = { DEFAULTS, SUGGESTED_ENDPOINT, CONFIRM_SCOPES, normalizeConfig, pickStorable, resolveConfirmScope }
