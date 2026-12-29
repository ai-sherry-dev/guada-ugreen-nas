#!/usr/bin/env node
/**
 * 从 NAS 的 openapi.json 生成 method → permission → operation 映射表。
 *
 * 生成物 lib/method-permissions.json 是脚本运行时的**读写门禁依据**：
 * 脚本里 `nas.call(group, service, method, request)` 每次调用都会查这张表：
 *   - 方法不在表里 → 拒绝（无法判定读写，fail-closed）
 *   - mode=readonly 且 operation !== 'read' → 拒绝
 *
 * 用法（NAS 上先把声明打包下来）：
 *   # 在 NAS 上
 *   tar -czf /tmp/ugreen-openapi.tgz $(find /ugreen/@appstore /volume1/@appstore -maxdepth 2 -name openapi.json)
 *   # 拉到本机解包后
 *   node scripts/build-method-permissions.mjs /path/to/extracted-dir
 *
 * openapi.json 是绿联各应用自带的权限声明（每个 permission 列出它管的 methods），
 * 固件升级后重跑本脚本即可。
 */

import fs from 'node:fs'
import path from 'node:path'

const root = process.argv[2]
if (!root) {
  console.error('用法：node scripts/build-method-permissions.mjs <含 openapi.json 的目录>')
  process.exit(2)
}

const files = []
;(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full)
    else if (entry.name === 'openapi.json') files.push(full)
  }
})(root)

if (!files.length) {
  console.error(`在 ${root} 下没有找到 openapi.json`)
  process.exit(2)
}

const sockets = {}
const permissions = {}
const methods = {}

for (const file of files) {
  const app = path.basename(path.dirname(file))
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
  const socketId = doc.socket && doc.socket.id
  if (socketId) sockets[socketId] = app

  for (const permission of doc.permissions || []) {
    const zh = (permission.i18n || []).find((item) => item.lang_name === 'zh-CN')
    permissions[permission.id] = { o: permission.operation, n: (zh && zh.name) || permission.id }
    for (const method of permission.methods || []) {
      const key = String(method).replace(/^\/+/, '')
      const existing = methods[key]
      if (existing && existing.p !== permission.id) {
        console.warn(`[warn] ${key} 被多个权限声明：${existing.p} / ${permission.id}，保留先出现的`)
        continue
      }
      methods[key] = { p: permission.id, o: permission.operation, s: socketId }
    }
  }
}

const out = {
  generatedAt: new Date().toISOString(),
  note: '由 NAS 上应用的 openapi.json 合并生成：method → 权限 → 操作类型（read/write/delete/execute）。未出现在本表里的方法一律拒绝，因为无法判定读写。重新生成见 scripts/build-method-permissions.mjs。',
  sockets,
  permissions,
  methods,
}

const target = path.resolve(process.cwd(), 'lib/method-permissions.json')
fs.writeFileSync(target, JSON.stringify(out))
const stats = { files: files.length, sockets: Object.keys(sockets).length, permissions: Object.keys(permissions).length, methods: Object.keys(methods).length }
console.log(`[ok] ${target}  ${stats.files} 份声明 / ${stats.sockets} 个 socket / ${stats.permissions} 项权限 / ${stats.methods} 个方法`)
const byOp = {}
for (const value of Object.values(methods)) byOp[value.o] = (byOp[value.o] || 0) + 1
console.log(`[ok] 操作分布：${JSON.stringify(byOp)}`)
