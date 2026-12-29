/**
 * method → 权限 → 操作类型 的查询层。
 *
 * 数据来自 NAS 上各应用的 openapi.json（scripts/build-method-permissions.mjs 生成）。
 * 脚本运行时用它在 `nas.call` 边界做门禁：
 *   - 方法未在表里 → 拒绝（无法判定读写，fail-closed）
 *   - mode=readonly 且 operation !== 'read' → 拒绝
 *   - 403 时给出缺哪项权限的中文名
 */

const data = require('./method-permissions.json')

const METHODS = data.methods || {}
const PERMISSIONS = data.permissions || {}

/** 统一的 method key：`Service/Method`（去掉可能的前导斜杠）。 */
const methodKey = (service, method) => `${String(service || '').replace(/^\/+/, '')}/${String(method || '').trim()}`

/**
 * 查一个方法声明的权限与操作类型。
 * @returns {{ permission: string, operation: 'read'|'write'|'delete'|'execute', socket: string } | null}
 */
function lookup(service, method) {
  const entry = METHODS[methodKey(service, method)]
  if (!entry) return null
  return { permission: entry.p, operation: entry.o, socket: entry.s }
}

const isWrite = (operation) => operation !== 'read'

/** 权限的中文名（403 文案用）。 */
function permissionLabel(id) {
  const info = PERMISSIONS[id]
  return info && info.n ? `${id}（${info.n}）` : id
}

/** 列出所有已声明方法，可按关键字过滤（供 nas.schema 使用）。 */
function listMethods(keyword) {
  const needle = String(keyword || '').toLowerCase()
  return Object.entries(METHODS)
    .filter(([key, value]) => !needle || key.toLowerCase().includes(needle) || value.p.toLowerCase().includes(needle))
    .map(([key, value]) => ({ key, ...value }))
}

/** 所有写类方法名（静态扫描脚本用）。 */
const WRITE_METHODS = Object.entries(METHODS).filter(([, value]) => isWrite(value.o)).map(([key]) => key)
const ALL_METHODS = Object.keys(METHODS)

module.exports = {
  data,
  methodKey,
  lookup,
  isWrite,
  permissionLabel,
  listMethods,
  WRITE_METHODS,
  ALL_METHODS,
  METHODS,
  PERMISSIONS,
}
