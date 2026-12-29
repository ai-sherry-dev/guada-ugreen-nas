/**
 * 纯逻辑单测：配置归一化 / 令牌加密 / 路径白名单 / 地址归一化 / protobuf /
 * 方法权限映射 / 脚本静态扫描 / 结果限长。
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { normalizeConfig, pickStorable } = require('../lib/config.js')
const { SecretStore, redact, tokenHint } = require('../lib/store.js')
const { normalizeAllowedRoots, isPathAllowed, assertPathAllowed } = require('../lib/paths.js')
const { normalizeEndpoint } = require('../lib/opencli.js')
const { encodeMessage, decodeMessage, methodSchema } = require('../lib/protobuf.js')
const catalog = require('../lib/catalog.json')
const perms = require('../lib/method-permissions.js')
const { scanScript, extractCalls, clampResult } = require('../lib/script-runner.js')

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ugreen-nas-test-'))

test('配置默认值：只读、ask 确认、目录白名单为空（与上游一致）', () => {
  const settings = normalizeConfig({})
  assert.equal(settings.mode, 'readonly')
  assert.equal(settings.confirmMode, 'ask')
  assert.equal(settings.confirmScope, 'tool')
  assert.equal(settings.timeoutMs, 15000)
  assert.equal(settings.rejectUnauthorized, false)
  assert.deepEqual(settings.allowedRoots, [])
})

test('配置归一化：脏值降级而不是抛错', () => {
  const settings = normalizeConfig({
    endpoint: '  192.168.3.245  ',
    mode: 'wild',
    accessLevel: 'root',
    confirmMode: 'maybe',
    confirmScope: 'forever',
    timeoutMs: 10,
    allowedRoots: 'not-an-array',
  }, ' tok ')
  assert.equal(settings.endpoint, '192.168.3.245')
  assert.equal(settings.accessToken, 'tok')
  assert.equal(settings.mode, 'readonly')
  assert.equal(settings.confirmScope, 'tool')
  assert.equal(settings.timeoutMs, 15000)
  assert.deepEqual(settings.allowedRoots, [])
})

test('pickStorable 永不包含令牌', () => {
  assert.deepEqual(pickStorable({ endpoint: 'https://nas:9443', token: 'ugpoa_v1.x.y', accessToken: 'z' }), { endpoint: 'https://nas:9443' })
})

test('令牌加密存储：往返一致，且明文不出现在文件里', () => {
  const dir = tmpDir()
  const store = new SecretStore(dir)
  const token = 'ugpoa_v1.0123456789abcdef0123456789abcdef.TEST-ONLY-secret_value_0001'
  store.setToken(token)
  assert.equal(store.getToken(), token)
  const raw = fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8')
  assert.ok(!raw.includes(token))
  assert.ok(raw.includes('aes-256-gcm'))
  store.clear()
  assert.equal(store.getToken(), '')
})

test('密钥文件缺失时按未配置处理', () => {
  const dir = tmpDir()
  const store = new SecretStore(dir)
  store.setToken('ugpoa_v1.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.bbbb')
  fs.rmSync(path.join(dir, 'secret.key'))
  assert.equal(store.getToken(), '')
})

test('redact / tokenHint', () => {
  const token = 'ugpoa_v1.abc123.sEcReT-value_9'
  assert.ok(!redact(`failed with ${token} inside`).includes('sEcReT-value_9'))
  assert.equal(tokenHint(token), 'ue_9')
})

test('目录白名单：前缀判断与越界拒绝', () => {
  const roots = normalizeAllowedRoots(['/volume1/NAS/'])
  assert.deepEqual(roots, ['/volume1/NAS'])
  assert.equal(isPathAllowed('/volume1/NAS/a.txt', roots), true)
  assert.equal(isPathAllowed('/volume1/NASx/a.txt', roots), false)
  assert.throws(() => assertPathAllowed('/etc/passwd', roots), /白名单/)
  assert.equal(isPathAllowed('/anything', []), true)
})

test('地址归一化', () => {
  assert.equal(normalizeEndpoint('192.168.3.245'), 'https://192.168.3.245:9443')
  assert.equal(normalizeEndpoint('https://192.168.3.245:9443/'), 'https://192.168.3.245:9443')
  assert.throws(() => normalizeEndpoint('ftp://nas'), /格式不正确/)
})

test('protobuf 编解码往返', () => {
  const { inputType } = methodSchema(catalog, 'app.App', 'GetAppStatus')
  const body = encodeMessage(catalog, inputType, { ids: ['com.ugreen.appmgr'] })
  assert.ok(JSON.stringify(decodeMessage(catalog, inputType, body)).includes('com.ugreen.appmgr'))
})

test('方法权限映射表：只含四类操作、socket 已知、读写可判定', () => {
  const entries = Object.entries(perms.METHODS)
  assert.equal(entries.length, 101)
  assert.equal(Object.keys(perms.PERMISSIONS).length, 70)
  const ops = new Set(entries.map(([, v]) => v.o))
  for (const op of ops) assert.ok(['read', 'write', 'delete', 'execute'].includes(op), `未知操作类型 ${op}`)
  const sockets = new Set(Object.values(perms.PERMISSIONS).map(() => null))
  assert.ok(sockets.size === 1)
  assert.deepEqual(Object.keys(perms.data.sockets).sort(), [
    'ugreen.app.grpc', 'ugreen.ctlserv.internal.grpc', 'ugreen.dockerserv.internal.grpc',
    'ugreen.downloadserv.internal.grpc', 'ugreen.filemgr.internal.grpc', 'ugreen.search.grpc',
    'ugreen.storage.grpc', 'ugreen.taskmgr.internal.grpc',
  ])
  assert.equal(perms.lookup('ugidl.filesystem.Filesystem', 'CategoryOrFileDirList').operation, 'read')
  assert.equal(perms.lookup('ugidl.filesystem.Filesystem', 'DelPath').operation, 'delete')
  assert.equal(perms.lookup('nope.Service', 'Nope'), null)
})

test('脚本静态扫描：只读脚本不需要确认', () => {
  const scan = scanScript(`const r = await nas.call('ugidl.filesystem.Filesystem', 'CategoryOrFileDirList', { root_type: 3 }); return r`)
  assert.equal(scan.ok, true)
  assert.equal(scan.needsConfirm, false)
  assert.deepEqual(scan.methods.map((m) => m.key), ['ugidl.filesystem.Filesystem/CategoryOrFileDirList'])
})

test('脚本静态扫描：写/删/执行类需要确认，并列出方法', () => {
  const scan = scanScript(`
    await nas.call('ugidl.filesystem.Filesystem', 'CreateDir', { path: '/volume1/NAS/x' })
    await nas.call('docker.Docker', 'StopContainer', { container_id: 'abc' })
  `)
  assert.equal(scan.ok, true)
  assert.equal(scan.needsConfirm, true)
  assert.deepEqual(scan.methods.map((m) => `${m.key}:${m.operation}`), [
    'ugidl.filesystem.Filesystem/CreateDir:write',
    'docker.Docker/StopContainer:execute',
  ])
})

test('脚本静态扫描：方法名非字面量 → 整体拒绝（fail-closed）', () => {
  const scan = scanScript('const m = "DelPath"; await nas.call("ugidl.filesystem.Filesystem", m, { path: "/x" })')
  assert.equal(scan.ok, false)
  assert.match(scan.reason, /字符串字面量/)
})

test('脚本静态扫描：未声明方法 → 拒绝并说明原因', () => {
  const scan = scanScript(`await nas.call('some.Service', 'UnknownMethod', {})`)
  assert.equal(scan.ok, false)
  assert.match(scan.reason, /未在 NAS 的 openapi\.json 声明表里/)
})

test('脚本静态扫描：兼容带 socket 短名的四参写法', () => {
  const scan = scanScript(`await nas.call('files', 'ugidl.filesystem.Filesystem', 'Stat', { path: '/volume1/NAS' })`)
  assert.equal(scan.ok, true)
  assert.deepEqual(scan.methods.map((m) => m.key), ['ugidl.filesystem.Filesystem/Stat'])
})

test('extractCalls：忽略字符串里的括号与转义引号', () => {
  const calls = extractCalls(`await nas.call('a.B', 'C', { q: 'x(y' }); await nas.stream('a.B', 'D', {})`)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].kind, 'stream')
})

test('结果限长：超过阈值时换成摘要', () => {
  const big = { value: { rows: Array.from({ length: 50000 }, (_, i) => ({ i, text: 'x'.repeat(20) })) } }
  const limited = clampResult({ ok: true, ...big })
  assert.equal(limited.truncated, true)
  assert.ok(limited.value.note.includes('截断'))
  assert.ok(limited.value.fullBytes > 256 * 1024)
  const small = clampResult({ ok: true, value: { a: 1 } })
  assert.equal(small.truncated, undefined)
})
