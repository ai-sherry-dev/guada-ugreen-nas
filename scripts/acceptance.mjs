/**
 * 真机验收（脚本版）：用假 ctx 装载插件，通过 ugreen_run 跑一段段脚本。
 *
 *   NAS_ROOT=/volume1/NAS node scripts/acceptance.mjs
 *
 * 令牌来源：NAS_TOKEN_FILE 指向的纯文本，或宿主里插件已保存的加密令牌（NAS_DATA_DIR）。
 * 写操作只在 $NAS_ROOT/ugreen-nas-script 下进行，结束时删除（进回收站）。
 */

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { apply } = require('../index.js')
const { SecretStore } = require('../lib/store.js')

const dataDir = process.env.NAS_DATA_DIR || 'C:/Users/22071/.guada-dev/plugins-data/ugreen-nas'
const token = process.env.NAS_TOKEN_FILE
  ? fs.readFileSync(process.env.NAS_TOKEN_FILE, 'utf8').trim()
  : new SecretStore(dataDir).getToken()
if (!token) {
  console.error('没有读到令牌：设置 NAS_TOKEN_FILE 或确认 NAS_DATA_DIR 下有加密令牌')
  process.exit(2)
}
const endpoint = process.env.NAS_ENDPOINT || 'https://192.168.3.245:9443'
const root = process.env.NAS_ROOT || '/volume1/NAS'
const dir = `${root}/ugreen-nas-script`

new SecretStore(dataDir).setToken(token)

function boot(config) {
  const tools = new Map()
  const rpc = {}
  const slots = []
  const skills = []
  apply({
    plugin: { id: 'ugreen-nas', dataDir, dir: path.resolve(import.meta.dirname, '..') },
    storage: {
      state: { config },
      async getData() { return this.state },
      async getValue(k, d) { return k in this.state ? this.state[k] : d },
      async setValue(k, v) { this.state[k] = v },
      async deleteValue(k) { delete this.state[k] },
    },
    logger: { debug() {}, info() {}, warn(m) { console.log('[warn]', m) }, error(m) { console.log('[error]', m) } },
    tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name) } },
    rpc: { register(m) { Object.assign(rpc, m) } },
    slots: { register(slot) { slots.push(slot) } },
    skills: { register(def) { skills.push(def) } },
  })
  return { run: (script, extra = {}) => tools.get('ugreen_run').execute({ script, ...extra }), rpc, skills, tools }
}

const main = boot({
  endpoint, mode: 'full', confirmMode: 'ask', allowedRoots: [root], timeoutMs: 20000,
})

const results = []
async function step(name, fn, { expectError = false, preview = 200 } = {}) {
  const started = Date.now()
  try {
    const out = await fn()
    const text = typeof out === 'string' ? out : JSON.stringify(out)
    const failed = /脚本执行失败|操作失败|未配置|拒绝|未执行|超时/.test(text)
    const ok = expectError ? failed : !failed
    results.push({ name, ok, ms: Date.now() - started, preview: text.replace(/\s+/g, ' ').slice(0, preview) })
    console.log(`${ok ? '✔' : '✖'} ${name}  ${Date.now() - started}ms\n    ${text.replace(/\s+/g, ' ').slice(0, preview)}`)
  } catch (error) {
    results.push({ name, ok: false, ms: Date.now() - started, preview: String(error && error.message) })
    console.log(`✖ ${name}  ${Date.now() - started}ms\n    ${error && error.message}`)
  }
}

console.log(`endpoint=${endpoint} root=${root} tools=${[...main.tools.keys()].join(',')} skills=${main.skills.map((s) => s.name).join(',')}\n`)

// ── 基础与设置 ──
await step('status（方法统计）', async () => {
  const s = await main.rpc.status()
  return `tools=${s.tools ? s.tools.length : 1} methods=${s.methods.total} perms=${s.methods.permissions} read=${s.methods.byOperation.read} write=${s.methods.byOperation.write}`
})
await step('test 连接', () => main.rpc.test({}))
await step('能力探测（8 组）', () => main.rpc.capabilities({ useSaved: true }))
await step('已装应用', () => main.rpc.probe_apps())

// ── 读脚本 ──
await step('脚本：列共享目录', () => main.run(`
  const r = await nas.call('ugidl.filesystem.Filesystem', 'CategoryOrFileDirList', { root_type: 3, limit: 10 })
  return { topPath: r.data.file_list.top_path, dirs: r.data.file_list.files.map(f => f.name) }
`))
await step('脚本：属性 + 并发两卷', () => main.run(`
  const [stat, vol] = await Promise.all([
    nas.call('ugidl.filesystem.Filesystem', 'Stat', { path: '${root}' }),
    nas.call('storage.Storage', 'VolumeList', {}),
  ])
  return { type: stat.stat.type, volumes: vol.volumes.map(v => ({ name: v.info.name, used: v.info.used, total: v.info.total })) }
`))
await step('脚本：系统指标', () => main.run(`
  const ov = await nas.call('taskserv.TaskManage', 'GetRunOverview', {})
  const cpu = await nas.call('taskserv.TaskManage', 'GetCpuMetric', {})
  const id = await nas.call('ctlserv.Internal', 'GetOsIdentity', {})
  return { model: id.identity && id.identity.model, version: id.identity && id.identity.system_version, cpu: ov.cpu_used_percent, cpu2: cpu.used_percent }
`))
await step('脚本：网卡（value=all）', () => main.run(`
  return await nas.call('ctlserv.Network', 'GetIfaceList', { value: 'all' })
`))
await step('脚本：Docker 容器', () => main.run(`
  const list = await nas.call('docker.Docker', 'ContainerList', { page_num: 1, page_size: 5 })
  return list.result.map(c => ({ name: c.name, status: c.status }))
`))
await step('脚本：下载任务 + 应用列表', () => main.run(`
  const [d, apps] = await Promise.all([
    nas.call('download.DownloadService', 'BatchGetDownloadTask', { task_ids: [] }),
    nas.call('app.App', 'DetailList', { option: { inst_only: true, need_update_only: false } }),
  ])
  return { downloads: Object.keys(d || {}).length, apps: (apps.apps || []).length }
`))
await step('脚本：nas.schema 查方法', () => main.run(`
  const s = nas.schema('container')
  return { count: s.count, first: s.methods.slice(0, 3).map(m => m.method) }
`))

// ── 写脚本（confirm: true）──
await step('脚本：mkdir + createfile', () => main.run(`
  await nas.call('ugidl.filesystem.Filesystem', 'CreateDir', { path: '${dir}', make_all: true })
  const r = await nas.call('ugidl.filesystem.Filesystem', 'CreateFile', {
    path: '${dir}/hello.txt', content: Buffer.from('hello from ugreen_run\\\\n第二行中文\\\\n'), exclusive: true,
  })
  return { path: r.stat && r.stat.path, size: r.stat && r.stat.size }
`, { confirm: true }))
await step('脚本：读回内容', () => main.run(`
  const r = await nas.call('ugidl.filesystem.Filesystem', 'ReadFile', { path: '${dir}/hello.txt' })
  return { text: Buffer.from(r.data, 'base64').toString('utf8') }
`))
await step('脚本：rename + 列目录', () => main.run(`
  await nas.call('ugidl.filesystem.Filesystem', 'Rename', { dir: '${dir}', old_name: 'hello.txt', new_name: 'hello2.txt' })
  const r = await nas.call('ugidl.filesystem.Filesystem', 'CategoryOrFileDirList', { path: '${dir}', limit: 10 })
  return r.data.file_list.files.map(f => f.name)
`, { confirm: true }))
await step('脚本：删除文件（回收站）', () => main.run(`
  const r = await nas.call('ugidl.filesystem.Filesystem', 'DelPath', { path: '${dir}/hello2.txt', forever: false })
  return r.receipt && r.receipt.final_path
`, { confirm: true }))
await step('脚本：删除目录（回收站）', () => main.run(`
  const r = await nas.call('ugidl.filesystem.Filesystem', 'DelPath', { path: '${dir}', forever: false })
  return r.receipt && r.receipt.final_path
`, { confirm: true }))

// ── 门禁 ──
await step('门禁：写脚本缺 confirm 被拒', () => main.run(`
  await nas.call('ugidl.filesystem.Filesystem', 'CreateDir', { path: '${root}/nope', make_all: false })
`), { expectError: true })
await step('门禁：方法名非字面量被拒', () => main.run(`
  const m = 'Stat'; return await nas.call('ugidl.filesystem.Filesystem', m, { path: '${root}' })
`), { expectError: true })
await step('门禁：未声明方法被拒', () => main.run(`
  return await nas.call('ugidl.filesystem.Filesystem', 'NotARealMethod', {})
`), { expectError: true })

const readonly = boot({ endpoint, mode: 'readonly', confirmMode: 'ask', allowedRoots: [root], timeoutMs: 20000 })
await step('门禁：只读模式拦写脚本', () => readonly.run(`
  await nas.call('ugidl.filesystem.Filesystem', 'CreateDir', { path: '${root}/nope2', make_all: false })
`, { confirm: true }), { expectError: true })
await step('门禁：只读模式放行读脚本', () => readonly.run(`
  const r = await nas.call('ugidl.filesystem.Filesystem', 'Stat', { path: '${root}' })
  return r.stat.type
`))

const failed = results.filter((r) => !r.ok)
console.log(`\n=== 汇总：${results.length - failed.length}/${results.length} 通过 ===`)
for (const item of failed) console.log(`✖ ${item.name}: ${item.preview}`)
process.exit(failed.length ? 1 : 0)
