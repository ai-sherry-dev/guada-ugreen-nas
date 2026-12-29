/**
 * 脚本执行器（主线程侧）：静态门禁 → 起 worker → 超时强杀 → 结果限长。
 *
 * 为什么要有静态门禁：一个脚本可能连续做多件事，跑到一半再问"要不要确认"是不可接受的。
 * 所以在执行前先扫一遍脚本里的 nas.call / nas.stream 调用：
 *   1. 服务名/方法名必须是字符串字面量，否则无法判定读写 → fail-closed；
 *   2. 方法必须在 openapi.json 声明表里，否则拒绝；
 *   3. 出现写/删/执行类方法 → 需要 confirm: true（除非 confirmMode=off）。
 */

const path = require('node:path')
const { Worker } = require('node:worker_threads')

const { lookup, isWrite, permissionLabel } = require('./method-permissions.js')

const RESULT_LIMIT_BYTES = 256 * 1024
const TRUNCATED_PREVIEW = 8 * 1024

/** 取出脚本里所有 `nas.call(...)` / `nas.stream(...)` 的实参片段（按括号配平）。 */
function extractCalls(script) {
  const calls = []
  const re = /nas\s*\.\s*(call|stream)\s*\(/g
  let match
  while ((match = re.exec(script)) !== null) {
    const start = re.lastIndex
    let depth = 1
    let i = start
    let quote = null
    for (; i < script.length && depth > 0; i += 1) {
      const ch = script[i]
      if (quote) {
        if (ch === '\\') i += 1
        else if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'" || ch === '`') quote = ch
      else if (ch === '(') depth += 1
      else if (ch === ')') depth -= 1
    }
    calls.push({ kind: match[1], args: script.slice(start, i - 1), index: match.index })
  }
  return calls
}

/** 按顶层逗号切分实参（忽略字符串、括号、花括号里的逗号）。 */
function splitTopLevelArgs(argsText) {
  const parts = []
  let depth = 0
  let quote = null
  let current = ''
  for (let i = 0; i < argsText.length; i += 1) {
    const ch = argsText[i]
    if (quote) {
      current += ch
      if (ch === '\\') { current += argsText[i + 1] ?? ''; i += 1 }
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; current += ch; continue }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1
    if (ch === ')' || ch === ']' || ch === '}') depth -= 1
    if (ch === ',' && depth === 0) { parts.push(current.trim()); current = ''; continue }
    current += ch
  }
  if (current.trim()) parts.push(current.trim())
  return parts
}

/** 实参是否为"纯字符串字面量"，返回其值或 null。 */
function pureStringLiteral(text) {
  const match = /^(['"])((?:\\.|(?!\1)[^\\])*)\1$/.exec(String(text || '').trim())
  return match ? match[2] : null
}

/**
 * 扫描脚本：返回 { ok, methods:[{key,operation,permission}], needsConfirm, reason }
 * ok=false 表示必须整体拒绝执行。
 */
function scanScript(script) {
  const calls = extractCalls(String(script || ''))
  const methods = []
  for (const call of calls) {
    const args = splitTopLevelArgs(call.args)
    // 支持 nas.call(service, method, request) 与 nas.call(group, service, method, request)
    const target = args.length >= 4
      ? { service: pureStringLiteral(args[1]), method: pureStringLiteral(args[2]), form: 4 }
      : { service: pureStringLiteral(args[0]), method: pureStringLiteral(args[1]), form: 3 }
    if (!target.service || !target.method) {
      return {
        ok: false,
        methods,
        needsConfirm: false,
        reason: `无法静态判定 ${call.kind} 调用的目标方法（服务名/方法名必须是字符串字面量）。`
          + '请把要调用的方法写成 nas.call(\'Service\', \'Method\', {...}) 的固定写法，避免拼接或变量。',
      }
    }
    const declared = lookup(target.service, target.method)
    if (!declared) {
      return {
        ok: false,
        methods,
        needsConfirm: false,
        reason: `方法未在 NAS 的 openapi.json 声明表里：${target.service}/${target.method}。`
          + '未声明的方法无法判定读写，按安全策略一律不执行；用 nas.schema("关键字") 查可用方法。',
      }
    }
    const key = `${target.service}/${target.method}`
    if (!methods.some((item) => item.key === key)) methods.push({ key, ...declared })
  }
  const needsConfirm = methods.some((item) => isWrite(item.operation))
  return { ok: true, methods, needsConfirm }
}

/** 执行脚本；返回 { ok, value, logs, durationMs, truncated } 或 { ok:false, error }。 */
function runScript({ script, args, settings, timeoutMs = 30000 }) {
  const scan = scanScript(script)
  if (!scan.ok) return Promise.resolve({ ok: false, error: scan.reason, scan })

  const started = Date.now()
  return new Promise((resolve) => {
    const worker = new Worker(path.join(__dirname, 'script-worker.js'), {
      workerData: {
        script,
        args: args === undefined ? null : args,
        settings: {
          endpoint: settings.endpoint,
          accessToken: settings.accessToken,
          timeoutMs: settings.timeoutMs,
          rejectUnauthorized: settings.rejectUnauthorized,
          mode: settings.mode,
          allowedRoots: settings.allowedRoots,
        },
        syncTimeoutMs: Math.min(timeoutMs, 10000),
      },
    })

    let settled = false
    const finish = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      worker.terminate().catch(() => {})
      resolve({ ...payload, durationMs: Date.now() - started, scan })
    }

    const timer = setTimeout(() => {
      finish({
        ok: false,
        error: `脚本执行超时（${timeoutMs}ms），已终止。把任务拆小，或用 nas.stream 处理大结果。`,
      })
    }, Math.max(timeoutMs, 5000))

    worker.on('message', (payload) => finish(payload))
    worker.on('error', (error) => finish({ ok: false, error: error && error.message ? error.message : String(error) }))
    worker.on('exit', (code) => {
      if (!settled) finish({ ok: false, error: `脚本线程提前退出（code=${code}）` })
    })
  })
}

/** 结果限长：超过 256KB 时换成摘要，避免把整棵目录树塞回上下文。 */
function clampResult(payload) {
  if (!payload || payload.ok !== true) return payload
  let text
  try {
    text = JSON.stringify(payload.value)
  } catch {
    return { ...payload, ok: false, error: '脚本返回值无法序列化' }
  }
  if (!text || Buffer.byteLength(text, 'utf8') <= RESULT_LIMIT_BYTES) return payload
  return {
    ...payload,
    truncated: true,
    value: {
      note: `结果超过 ${Math.round(RESULT_LIMIT_BYTES / 1024)}KB，已截断。请在脚本里先聚合/过滤，或只 return 摘要字段。`,
      preview: text.slice(0, TRUNCATED_PREVIEW),
      fullBytes: Buffer.byteLength(text, 'utf8'),
    },
  }
}

module.exports = { runScript, scanScript, extractCalls, clampResult, RESULT_LIMIT_BYTES }
