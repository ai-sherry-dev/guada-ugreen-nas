/**
 * 脚本执行 worker：把模型写的脚本放进独立线程的 vm 上下文里跑。
 *
 * 注入给脚本的只有：
 *   nas.call(service, method, request)      —— 一次 OpenCLI 一元调用
 *   nas.call(group, service, method, req)   —— 兼容带 socket 短名的写法
 *   nas.stream(service, method, request)    —— 服务端流式方法（应用安装/全局搜索）
 *   nas.schema(keyword)                     —— 查 catalog 里的方法/字段
 *   nas.guardPath(path, label)              —— 目录白名单校验
 *   log(...) / args                          —— 调试输出与入参
 *
 * 所有出网调用都在 nas.call 里过门禁（只读模式、方法白名单、路径白名单），
 * 脚本自身拿不到 require / process / fs。
 */

const { parentPort, workerData } = require('node:worker_threads')
const vm = require('node:vm')

const { OpenCLIClient, OpenCLIError, unwrapOpenCLIResult } = require('./opencli.js')
const { assertPathAllowed } = require('./paths.js')
const { lookup, isWrite, permissionLabel, listMethods } = require('./method-permissions.js')
const catalog = require('./catalog.json')

const settings = workerData.settings
const logs = []
const MAX_LOGS = 50

const client = new OpenCLIClient({
  endpoint: settings.endpoint,
  token: settings.accessToken,
  timeoutMs: settings.timeoutMs,
  rejectUnauthorized: settings.rejectUnauthorized,
})

const log = (...parts) => {
  if (logs.length >= MAX_LOGS) return
  logs.push(parts.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' ').slice(0, 400))
}

/** 参数里这些字段一律当路径处理，做白名单校验。 */
const PATH_FIELDS = ['path', 'paths', 'src', 'dst_dir', 'dstDir', 'save_directory', 'saveDirectory', 'search_paths', 'searchPaths', 'dir', 'root']

function guardRequestPaths(request) {
  if (!request || typeof request !== 'object') return
  for (const [key, value] of Object.entries(request)) {
    if (!PATH_FIELDS.includes(key)) continue
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item === 'string' && item.startsWith('/')) assertPathAllowed(item, settings.allowedRoots, `参数 ${key}`)
    }
  }
}

/** 解析 (service, method) 两种调用形式。 */
function parseTarget(args) {
  if (args.length >= 4) return { service: args[1], method: args[2], request: args[3] }
  return { service: args[0], method: args[1], request: args[2] }
}

async function call(...args) {
  const { service, method, request } = parseTarget(args)
  const declared = lookup(service, method)
  if (!declared) {
    throw new Error(
      `方法未被 NAS 的 openapi.json 声明，已拒绝：${service}/${method}。`
      + '用 nas.schema("关键字") 查可用方法与权限；未声明的方法无法判定读写，按安全策略一律不执行。',
    )
  }
  if (settings.mode === 'readonly' && isWrite(declared.operation)) {
    throw new Error(
      `当前是只读模式，${service}/${method} 属于 ${declared.operation} 操作（权限 ${permissionLabel(declared.permission)}）。`
      + '请在插件设置里把访问模式改为「读写」后重试。',
    )
  }
  guardRequestPaths(request)
  try {
    const result = await client.call({ socketId: declared.socket, service, method, request: request || {}, catalog })
    return unwrapOpenCLIResult(result)
  } catch (error) {
    if (error instanceof OpenCLIError && (error.status === 403 || error.code === 'grpc_7')) {
      throw new Error(`绿联 NAS 拒绝访问（${error.message}）。需要令牌包含 ${permissionLabel(declared.permission)} 权限。`)
    }
    throw error
  }
}

async function stream(...args) {
  const { service, method, request } = parseTarget(args)
  const declared = lookup(service, method)
  if (!declared) throw new Error(`方法未被 NAS 的 openapi.json 声明，已拒绝：${service}/${method}。`)
  if (settings.mode === 'readonly' && isWrite(declared.operation)) {
    throw new Error(`当前是只读模式，${service}/${method} 属于 ${declared.operation} 操作，已拒绝。`)
  }
  return client.callStream({
    socketId: declared.socket,
    service,
    method,
    request: request || {},
    catalog,
    timeoutMs: Math.max(settings.timeoutMs, 30000),
  })
}

/** catalog 检索：给模型按关键字找方法与字段。 */
function schema(keyword) {
  const needle = String(keyword || '').toLowerCase()
  const methods = listMethods(needle).slice(0, 20).map((entry) => {
    const [service, method] = entry.key.split('/')
    const found = catalog.services[service] && catalog.services[service].methods[method]
    const shape = (typeName) => {
      const name = String(typeName || '').replace(/^\./, '')
      const message = catalog.messages[name]
      if (!message) return []
      return message.fields.map((field) => `${field.name}${field.repeated ? '[]' : ''}:${field.type}${field.typeName ? `<${String(field.typeName).replace(/^\./, '')}>` : ''}`)
    }
    return {
      method: entry.key,
      permission: entry.p,
      operation: entry.o,
      requestFields: found ? shape(found.input) : [],
      responseFields: found ? shape(found.output).slice(0, 12) : [],
    }
  })
  return { count: methods.length, methods }
}

const nas = { call, stream, schema, guardPath: (value, label) => assertPathAllowed(value, settings.allowedRoots, label || '路径') }

async function main() {
  const context = vm.createContext({
    nas,
    log,
    args: workerData.args === undefined ? null : workerData.args,
    // 二进制处理需要 Buffer；只给 Buffer，不给 fs / require / process
    Buffer,
    console: { log, warn: log, error: log, info: log },
  })
  const wrapper = `(async () => {\n${workerData.script}\n})()`
  let value
  try {
    const compiled = new vm.Script(wrapper, { filename: 'ugreen-script.js', lineOffset: -1 })
    value = await compiled.runInContext(context, { timeout: workerData.syncTimeoutMs || 10000 })
  } catch (error) {
    parentPort.postMessage({ ok: false, error: describe(error), logs })
    return
  }
  try {
    parentPort.postMessage({ ok: true, value: value === undefined ? null : value, logs })
  } catch (error) {
    parentPort.postMessage({ ok: false, error: `脚本返回值必须可 JSON 序列化：${error.message}`, logs })
  }
}

function describe(error) {
  if (!error) return '未知错误'
  if (error instanceof OpenCLIError) {
    const hint = error.requestId ? `（request_id: ${error.requestId}）` : ''
    return `${error.message}${hint}`
  }
  return error.message || String(error)
}

main().catch((error) => {
  parentPort.postMessage({ ok: false, error: describe(error), logs })
})
