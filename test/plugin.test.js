/**
 * 插件装载与门禁测试：用假 ctx 跑 apply()，不连 NAS、不依赖宿主。
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

function makeCtx({ stored = {}, dataDir, pluginDir } = {}) {
  const tools = new Map()
  const rpc = {}
  const slots = []
  const skills = []
  const state = { stored: { ...stored } }
  return {
    ctx: {
      plugin: { id: 'ugreen-nas', dataDir, dir: pluginDir || path.resolve(__dirname, '..') },
      storage: {
        getData: async () => state.stored,
        getValue: async (key, fallback) => (key in state.stored ? state.stored[key] : fallback),
        setValue: async (key, value) => { state.stored[key] = value },
        deleteValue: async (key) => { delete state.stored[key] },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      tools: {
        register(def) {
          tools.set(def.name, def)
          return () => tools.delete(def.name)
        },
      },
      rpc: { register(methods) { Object.assign(rpc, methods) } },
      slots: { register(slot) { slots.push(slot) } },
      skills: { register(def) { skills.push(def) } },
    },
    tools,
    rpc,
    slots,
    skills,
    state,
  }
}

const TOKEN = 'ugpoa_v1.0123456789abcdef0123456789abcdef.TEST-ONLY-secret_value_0001'

const { apply } = require('../index.js')
const { SecretStore } = require('../lib/store.js')

function boot(config = {}, { token = '' } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ugreen-nas-plugin-'))
  if (token) new SecretStore(dataDir).setToken(token)
  const harness = makeCtx({ stored: { config }, dataDir })
  apply(harness.ctx)
  return harness
}

const READ_SCRIPT = `const r = await nas.call('ugidl.filesystem.Filesystem', 'Stat', { path: '/volume1/NAS' }); return r.stat`
const WRITE_SCRIPT = `await nas.call('ugidl.filesystem.Filesystem', 'CreateDir', { path: '/volume1/NAS/x', make_all: true }); return 'ok'`

test('装载：只注册一个 ugreen_run + settings 槽位 + skill + RPC', () => {
  const { tools, rpc, slots, skills } = boot({ endpoint: 'https://192.168.3.245:9443' }, { token: TOKEN })
  assert.deepEqual([...tools.keys()], ['ugreen_run'])
  assert.equal(tools.get('ugreen_run').readOnly, false)
  assert.ok(tools.get('ugreen_run').parameters.script.required)
  assert.deepEqual(slots.map((slot) => slot.name), ['settings'])
  assert.equal(slots[0].component, 'UgreenNasSettings')
  assert.equal(skills.length, 1)
  assert.equal(skills[0].name, 'ugreen-cli')
  assert.match(skills[0].content, /nas\.call/)
  for (const method of ['status', 'save', 'test', 'capabilities', 'probe_apps', 'unbind']) {
    assert.equal(typeof rpc[method], 'function', `缺少 RPC ${method}`)
  }
})

test('未配置时：直接给出可操作提示，不执行脚本', async () => {
  const { tools } = boot({})
  const out = await tools.get('ugreen_run').execute({ script: READ_SCRIPT, confirm: true })
  assert.match(out, /未配置/)
  assert.match(out, /设置 → 插件/)
})

test('空 script / 非字面量方法名：拒绝且不执行', async () => {
  const { tools } = boot({ endpoint: 'https://192.168.3.245:9443' }, { token: TOKEN })
  assert.match(await tools.get('ugreen_run').execute({}), /script 不能为空/)

  const out = await tools.get('ugreen_run').execute({
    script: 'const m = "Stat"; return await nas.call("ugidl.filesystem.Filesystem", m, { path: "/volume1/NAS" })',
  })
  assert.match(out, /脚本未执行/)
  assert.match(out, /字符串字面量/)
})

test('只读模式：含写方法的脚本被拦，且提示改写模式', async () => {
  const { tools } = boot({ endpoint: 'https://192.168.3.245:9443', mode: 'readonly' }, { token: TOKEN })
  const out = await tools.get('ugreen_run').execute({ script: WRITE_SCRIPT, confirm: true })
  assert.match(out, /只读模式/)
  assert.match(out, /CreateDir（write）/)
  assert.match(out, /脚本未执行/)
})

test('确认门：写脚本缺 confirm 时要求确认；读脚本不需要', async () => {
  const { tools } = boot({ endpoint: 'https://127.0.0.1:1', mode: 'full', confirmMode: 'ask' }, { token: TOKEN })
  const blocked = await tools.get('ugreen_run').execute({ script: WRITE_SCRIPT })
  assert.match(blocked, /confirm: true/)
  assert.match(blocked, /脚本未执行/)

  // 读脚本会放行到网络层，这里应当报连接失败而不是门禁
  const readOut = await tools.get('ugreen_run').execute({ script: READ_SCRIPT })
  assert.doesNotMatch(readOut, /confirm: true/)
  assert.match(readOut, /脚本执行失败|无法连接|ECONNREFUSED/)
})

test('confirmMode=off 时不再要求确认', async () => {
  const { tools } = boot({ endpoint: 'https://127.0.0.1:1', mode: 'full', confirmMode: 'off' }, { token: TOKEN })
  const out = await tools.get('ugreen_run').execute({ script: WRITE_SCRIPT })
  assert.doesNotMatch(out, /confirm: true/)
})

test('目录白名单：脚本里的越界路径在 worker 内被拒', async () => {
  const { tools } = boot({
    endpoint: 'https://192.168.3.245:9443', mode: 'readonly', allowedRoots: ['/volume1/NAS'],
  }, { token: TOKEN })
  const out = await tools.get('ugreen_run').execute({
    script: `return await nas.call('ugidl.filesystem.Filesystem', 'Stat', { path: '/etc/passwd' })`,
  })
  assert.match(out, /白名单|脚本执行失败/)
  assert.match(out, /白名单/)
})

test('RPC status：不回显令牌，给方法统计与工具信息', async () => {
  const { rpc } = boot({ endpoint: 'https://192.168.3.245:9443', mode: 'readonly' }, { token: TOKEN })
  const status = await rpc.status()
  assert.equal(status.hasToken, true)
  assert.equal(status.tokenHint, TOKEN.slice(-4))
  assert.ok(!JSON.stringify(status).includes(TOKEN), 'RPC 响应里不能出现完整令牌')
  assert.equal(status.methods.total, 101)
  assert.equal(status.methods.permissions, 70)
  assert.equal(status.methods.byOperation.read, 63)
  assert.equal(status.tool.name, 'ugreen_run')
  assert.equal(status.groups.length, 8)
})

test('RPC save：保存配置、令牌不回显、令牌不落设置组', async () => {
  const { rpc, state } = boot({ endpoint: '' })
  const saved = await rpc.save({ endpoint: '192.168.3.245', mode: 'full', allowedRoots: ['/volume1/NAS/'], token: TOKEN })
  assert.equal(saved.endpoint, 'https://192.168.3.245:9443')
  assert.equal(saved.mode, 'full')
  assert.deepEqual(saved.allowedRoots, ['/volume1/NAS'])
  assert.equal(saved.hasToken, true)
  assert.ok(!JSON.stringify(saved).includes(TOKEN))
  assert.ok(!JSON.stringify(state.stored).includes(TOKEN))

  const kept = await rpc.save({ token: '' })
  assert.equal(kept.hasToken, true)
})

test('RPC unbind / test', async () => {
  const { rpc } = boot({ endpoint: 'https://192.168.3.245:9443' }, { token: TOKEN })
  const after = await rpc.unbind()
  assert.equal(after.hasToken, false)
  assert.equal(after.endpoint, '')

  const result = await rpc.test({ endpoint: 'https://127.0.0.1:1', token: TOKEN })
  assert.equal(result.ok, false)
  assert.ok(!JSON.stringify(result).includes(TOKEN))
})
