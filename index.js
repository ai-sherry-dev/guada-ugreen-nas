/**
 * guada-ugreen-nas — 把绿联 NAS（UGOS Pro）的 OpenCLI 接口接进 GuaDa。
 *
 * 单一工具 `ugreen_run`：模型写一段脚本，脚本里用注入的 `nas.call(service, method, request)`
 * 直接调 NAS 的 OpenCLI 方法。协议知识（服务/方法/字段）由 skill `ugreen-cli` 按需加载，
 * 常驻上下文只剩一个工具的描述。
 *
 * 三道门禁（GuaDa 的 dangerLevel 没有消费方，所以都在插件内实现）：
 *   1. 只读模式：`nas.call` 在 worker 里按 method→permission→operation 映射拒绝写/删/执行方法；
 *   2. 方法白名单：未在 NAS openapi.json 声明的方法一律拒绝（无法判定读写 → fail-closed）；
 *   3. 目录白名单 + confirm：请求里的路径参数过白名单；脚本里出现写类方法时要求 confirm:true，
 *      且执行前静态扫描，方法名非字面量 → 整体拒绝，避免"跑到一半再问"。
 *
 * 令牌不落在设置组（configSchema 的 password 会明文回显），改由 lib/store.js 加密存放。
 */

const fs = require('node:fs')
const path = require('node:path')

const { OpenCLIClient, OpenCLIError, normalizeEndpoint, unwrapOpenCLIResult } = require('./lib/opencli.js')
const { Capabilities, GROUPS } = require('./lib/capabilities.js')
const { normalizeConfig, pickStorable, SUGGESTED_ENDPOINT, DEFAULTS } = require('./lib/config.js')
const { SecretStore, redact, tokenHint } = require('./lib/store.js')
const { runScript, scanScript, clampResult } = require('./lib/script-runner.js')
const { METHODS, PERMISSIONS } = require('./lib/method-permissions.js')

const catalog = require('./lib/catalog.json')

const SOCKET = {
  app: 'ugreen.app.grpc',
  files: 'ugreen.filemgr.internal.grpc',
  storage: 'ugreen.storage.grpc',
  tasks: 'ugreen.taskmgr.internal.grpc',
  docker: 'ugreen.dockerserv.internal.grpc',
  downloads: 'ugreen.downloadserv.internal.grpc',
  ctl: 'ugreen.ctlserv.internal.grpc',
  search: 'ugreen.search.grpc',
}

const GROUP_META = {
  app: { label: '应用中心', hint: '应用列表、安装、卸载、启停' },
  files: { label: '文件', hint: '浏览/读取/写入/重命名/删除、标签与配额' },
  storage: { label: '存储', hint: '磁盘、存储池、卷、S.M.A.R.T.' },
  tasks: { label: '任务与指标', hint: 'CPU/内存/网络/磁盘/进程指标' },
  docker: { label: 'Docker', hint: '容器、Compose 项目、镜像' },
  downloads: { label: '下载', hint: '下载任务创建、暂停、恢复、移除' },
  ctl: { label: '控制面板', hint: '系统信息、账号、硬件、网络' },
  search: { label: '全局搜索', hint: '按文件名递归检索' },
}

const SOCKET_TO_GROUP = Object.fromEntries(Object.entries(SOCKET).map(([group, socket]) => [socket, group]))

/**
 * 备用的单色侧栏图标（照 UGOS 官方标志的轮廓重画：四个盘位 + 三个指示灯）。
 * 当前**不启用** —— 侧栏回退到 manifest.icon 的官方图；若以后想要线条风格，
 * 在 registerSlot 的 meta 里加 `iconSvg: NAS_ICON_SVG` 即可，宿主优先用它。
 */
const NAS_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" width="100%" height="100%" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2.2" y="3.2" width="15.6" height="13.6" rx="2.6"/><rect x="4.6" y="5.4" width="2.1" height="6.2" rx="0.9"/><rect x="7.8" y="5.4" width="2.1" height="6.2" rx="0.9"/><rect x="11" y="5.4" width="2.1" height="6.2" rx="0.9"/><rect x="14.2" y="5.4" width="2.1" height="6.2" rx="0.9"/><circle cx="7" cy="14.4" r="0.7" fill="currentColor" stroke="none"/><circle cx="10" cy="14.4" r="0.7" fill="currentColor" stroke="none"/><circle cx="13" cy="14.4" r="0.7" fill="currentColor" stroke="none"/></svg>'
void NAS_ICON_SVG

const TOOL_DESCRIPTION = `在绿联 NAS（UGOS Pro）上执行一段 JavaScript 脚本，用来查询或操作 NAS。
脚本里可用：
- \`nas.call(service, method, request)\` —— 一次 OpenCLI 调用，返回解码后的对象（只读模式会拒绝写方法）
- \`nas.stream(service, method, request)\` —— 服务端流式方法（应用安装/更新、全局搜索）
- \`nas.schema(keyword)\` —— 按关键字查方法与字段（服务名、方法名、请求字段）
- \`nas.guardPath(path, label?)\` —— 目录白名单校验
- \`log(...)\` 调试输出、\`args\` 入参
例子：\`const r = await nas.call('ugidl.filesystem.Filesystem', 'CategoryOrFileDirList', { root_type: 3, limit: 10 }); return r.data.file_list.files.map(f => f.path)\`
先用 skill \`ugreen-cli\` 查服务/方法/字段名；方法名必须写成字符串字面量（不可拼接），否则会被拒绝执行。
返回值为脚本 \`return\` 的数据（需可 JSON 序列化，超过 256KB 会被截断）。`

const TOOL_PARAMETERS = {
  script: {
    type: 'string',
    required: true,
    description: '要执行的 JavaScript 脚本体（不要包 (async()=>{}) 外壳，直接写 await/return）',
  },
  args: { type: 'object', description: '可选：以全局 `args` 传入脚本的入参对象' },
  confirm: {
    type: 'boolean',
    required: false,
    description: '脚本含写/删/执行类方法时必须传 true；先在回复里向用户说明要做什么并取得同意',
  },
  timeoutMs: { type: 'integer', required: false, description: '脚本超时毫秒数，默认 30000，上限 120000' },
}

function apply(ctx) {
  const pluginId = (ctx.plugin && ctx.plugin.id) || 'ugreen-nas'
  const pluginDir = (ctx.plugin && ctx.plugin.dir) || ''
  const dataDir = (ctx.plugin && ctx.plugin.dataDir) || ''
  const secrets = dataDir ? new SecretStore(dataDir) : null

  const state = { settings: normalizeConfig({}), loaded: false }
  let client = null
  let capabilities = null
  let loading = null

  const log = {
    debug: (m) => ctx.logger && typeof ctx.logger.debug === 'function' && ctx.logger.debug(redact(m)),
    info: (m) => ctx.logger && typeof ctx.logger.info === 'function' && ctx.logger.info(redact(m)),
    warn: (m) => ctx.logger && typeof ctx.logger.warn === 'function' && ctx.logger.warn(redact(m)),
    error: (m) => ctx.logger && typeof ctx.logger.error === 'function' && ctx.logger.error(redact(m)),
  }

  const makeClient = (settings) => new OpenCLIClient({
    endpoint: settings.endpoint,
    token: settings.accessToken,
    timeoutMs: settings.timeoutMs,
    rejectUnauthorized: settings.rejectUnauthorized,
  })

  const rebuild = () => {
    try {
      client = makeClient(state.settings)
    } catch (error) {
      client = new OpenCLIClient({})
      state.settings = { ...state.settings, endpoint: '' }
      log.warn(`endpoint 配置无效，已按未配置处理：${redact(error && error.message)}`)
    }
    capabilities = new Capabilities({
      configured: () => Boolean(state.settings.endpoint && state.settings.accessToken),
      probe: (probe) => client.call({ ...probe, catalog }),
    })
  }

  const readStored = async () => {
    try {
      const raw = ctx.storage && typeof ctx.storage.getData === 'function' ? await ctx.storage.getData() : {}
      const stored = raw && typeof raw === 'object' && raw.config && typeof raw.config === 'object' ? raw.config : raw
      return stored && typeof stored === 'object' ? stored : {}
    } catch (error) {
      log.warn(`读取插件配置失败，按默认值运行：${redact(error && error.message)}`)
      return {}
    }
  }

  const load = async () => {
    const stored = await readStored()
    state.settings = normalizeConfig(stored, secrets ? secrets.getToken() : '')
    rebuild()
    state.loaded = true
    return state.settings
  }

  const ensureReady = () => {
    if (state.loaded) return Promise.resolve(state.settings)
    if (!loading) loading = load().catch((error) => { state.loaded = true; throw error })
    return loading
  }

  const persistConfig = async (patch) => {
    const stored = await readStored()
    const next = { ...stored, ...pickStorable(patch) }
    await ctx.storage.setValue('config', next)
    return next
  }

  // ── 唯一工具：ugreen_run ──
  const runDisposer = ctx.tools.register({
    name: 'ugreen_run',
    description: TOOL_DESCRIPTION,
    parameters: TOOL_PARAMETERS,
    readOnly: false,
    async execute(rawArgs = {}) {
      try {
        await ensureReady()
        const settings = state.settings
        if (!settings.endpoint || !settings.accessToken) {
          return '绿联 NAS 未配置：请在「设置 → 插件 → 绿联 NAS」填写 NAS 地址与访问令牌。'
        }
        const script = String(rawArgs.script || '').trim()
        if (!script) return 'script 不能为空：请写一段使用 nas.call(...) 的脚本。'
        const timeoutMs = Math.min(Math.max(Number(rawArgs.timeoutMs) || 30000, 5000), 120000)

        // 执行前先做静态门禁：脚本一旦跑起来就可能有副作用，所以确认与只读判定必须前置。
        const scan = scanScript(script)
        if (!scan.ok) return `脚本未执行：${scan.reason}`

        const writeMethods = scan.methods.filter((item) => item.operation !== 'read')
        if (settings.mode === 'readonly' && writeMethods.length) {
          return `当前是只读模式，脚本里的 ${writeMethods.map((m) => `${m.key}（${m.operation}）`).join('、')} 会被拒绝。`
            + '请在插件设置里把访问模式改为「读写」后重试。脚本未执行。'
        }
        if (writeMethods.length && settings.confirmMode !== 'off' && rawArgs.confirm !== true) {
          return `该脚本会改动 NAS：${writeMethods.map((m) => `${m.key}（${m.operation}）`).join('、')}\n\n`
            + '请先向用户说明要做什么，得到同意后再带 `confirm: true` 重新调用。脚本未执行。'
        }

        const result = clampResult(await runScript({
          script,
          args: rawArgs.args,
          settings,
          timeoutMs,
        }))

        if (!result.ok) {
          const logs = result.logs && result.logs.length ? `\n\n调试输出：\n${result.logs.join('\n')}` : ''
          return `脚本执行失败：${redact(result.error)}\n耗时 ${result.durationMs}ms${logs}`
        }

        const payload = result.truncated
          ? result.value
          : result.value === null || result.value === undefined ? null : result.value
        const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
        const meta = [
          `${result.durationMs}ms`,
          result.scan && result.scan.methods.length ? `调用：${result.scan.methods.map((m) => m.key).join(', ')}` : '',
          result.logs && result.logs.length ? `日志：${result.logs.join(' | ')}` : '',
        ].filter(Boolean).join('　')
        return text === null ? `脚本执行完成（${meta}），无返回值。` : `${text}\n\n—— ${meta}`
      } catch (error) {
        const message = error instanceof OpenCLIError
          ? `${error.message}${error.requestId ? `（request_id: ${error.requestId}）` : ''}`
          : error && error.message ? error.message : String(error)
        return `绿联 NAS 操作失败：${redact(message)}`
      }
    },
  })

  // ── 技能：协议与方法速查（按需加载，不进常驻上下文）──
  try {
    const skillDir = pluginDir ? path.join(pluginDir, 'skills', 'ugreen-cli') : ''
    const skillFile = skillDir ? path.join(skillDir, 'SKILL.md') : ''
    if (skillFile && fs.existsSync(skillFile)) {
      ctx.skills.register({
        name: 'ugreen-cli',
        description: '绿联 NAS OpenCLI 方法速查：服务名、方法名、请求字段、常用脚本示例',
        content: fs.readFileSync(skillFile, 'utf8'),
        resourceBase: { kind: 'directory', path: skillDir },
      })
    } else {
      log.warn('skills/ugreen-cli/SKILL.md 不存在，跳过技能注册')
    }
  } catch (error) {
    log.warn(`技能注册失败：${error && error.message}`)
  }

  // ── RPC：设置页 ──
  const methodSummary = () => {
    const byOperation = {}
    const byGroup = {}
    for (const [key, value] of Object.entries(METHODS)) {
      byOperation[value.o] = (byOperation[value.o] || 0) + 1
      const group = SOCKET_TO_GROUP[value.s] || value.s
      byGroup[group] = byGroup[group] || { group, label: (GROUP_META[group] && GROUP_META[group].label) || group, count: 0 }
      byGroup[group].count += 1
    }
    return {
      total: Object.keys(METHODS).length,
      permissions: Object.keys(PERMISSIONS).length,
      byOperation,
      byGroup: Object.values(byGroup).sort((a, b) => b.count - a.count),
    }
  }

  const statusPayload = async () => {
    await ensureReady()
    const settings = state.settings
    return {
      endpoint: settings.endpoint,
      suggestedEndpoint: SUGGESTED_ENDPOINT,
      hasToken: Boolean(settings.accessToken),
      tokenHint: tokenHint(settings.accessToken),
      mode: settings.mode,
      accessLevel: settings.accessLevel,
      confirmMode: settings.confirmMode,
      confirmScope: settings.confirmScope,
      allowedRoots: settings.allowedRoots,
      timeoutMs: settings.timeoutMs,
      rejectUnauthorized: settings.rejectUnauthorized,
      defaults: DEFAULTS,
      groups: GROUPS.map((group) => ({ id: group, ...GROUP_META[group] })),
      capabilities: capabilities.snapshot(),
      methods: methodSummary(),
      tool: { name: 'ugreen_run', description: TOOL_DESCRIPTION.length },
    }
  }

  const buildCandidate = (args = {}) => {
    const patch = pickStorable(args)
    const endpoint = patch.endpoint !== undefined ? patch.endpoint : state.settings.endpoint
    const token = args.token ? String(args.token).trim() : state.settings.accessToken
    const settings = normalizeConfig({ ...state.settings, ...patch, endpoint }, token)
    return { settings, client: makeClient(settings) }
  }

  const testConnection = async (args = {}) => {
    await ensureReady()
    const { settings, client: probeClient } = buildCandidate(args)
    if (!settings.endpoint) return { ok: false, message: '请先填写 NAS 地址' }
    if (!settings.accessToken) return { ok: false, message: '请先填写访问令牌' }
    const started = Date.now()
    try {
      const raw = await probeClient.call({
        socketId: SOCKET.app,
        service: 'app.App',
        method: 'GetAppStatus',
        request: { ids: ['com.ugreen.appmgr'] },
        catalog,
      })
      const value = unwrapOpenCLIResult(raw) || {}
      const status = (value.status && value.status['com.ugreen.appmgr']) || {}
      return {
        ok: true,
        endpoint: settings.endpoint,
        elapsedMs: Date.now() - started,
        appManager: status,
        message: `连接成功（${Date.now() - started}ms）：应用中心${status.is_installed ? '已安装' : '未安装'}${status.is_running ? '、运行中' : ''}`,
      }
    } catch (error) {
      return {
        ok: false,
        endpoint: settings.endpoint,
        elapsedMs: Date.now() - started,
        code: error && error.code,
        status: error && error.status,
        message: error instanceof OpenCLIError ? `连接失败：${redact(error.message)}` : `连接失败：${redact(error && error.message)}`,
      }
    }
  }

  ctx.rpc.register({
    status: () => statusPayload(),

    save: async (args = {}) => {
      await ensureReady()
      // 只有影响连接/可见性的字段变化时才需要重探能力；改超时、白名单之类不必打 NAS。
      const prev = {
        endpoint: state.settings.endpoint,
        token: state.settings.accessToken,
        mode: state.settings.mode,
        accessLevel: state.settings.accessLevel,
      }
      const patch = { ...(args || {}) }
      const token = typeof patch.token === 'string' ? patch.token.trim() : ''
      delete patch.token
      if (patch.endpoint !== undefined) patch.endpoint = patch.endpoint ? normalizeEndpoint(patch.endpoint) : ''
      if (Array.isArray(patch.allowedRoots)) patch.allowedRoots = patch.allowedRoots.map((v) => String(v).trim()).filter(Boolean)
      await persistConfig(patch)
      if (token) {
        if (!secrets) throw new Error('插件数据目录不可用，无法保存令牌')
        secrets.setToken(token)
      }
      const stored = await readStored()
      state.settings = normalizeConfig({ ...stored, ...pickStorable(patch) }, secrets ? secrets.getToken() : '')
      rebuild()
      const needsProbe = prev.endpoint !== state.settings.endpoint
        || prev.token !== state.settings.accessToken
        || prev.mode !== state.settings.mode
        || prev.accessLevel !== state.settings.accessLevel
      if (needsProbe) await capabilities.refresh({ force: true }).catch(() => {})
      return statusPayload()
    },

    test: (args = {}) => testConnection(args),

    capabilities: async (args = {}) => {
      await ensureReady()
      if (args && args.useSaved === true) return capabilities.refresh({ force: true })
      const { settings, client: probeClient } = buildCandidate(args)
      if (!settings.endpoint || !settings.accessToken) return capabilities.snapshot()
      const probeCapabilities = new Capabilities({
        configured: () => true,
        probe: (probe) => probeClient.call({ ...probe, catalog }),
      })
      return probeCapabilities.refresh({ force: true })
    },

    probe_apps: async (args = {}) => {
      await ensureReady()
      // 与「测试连接」一致：用表单当前值（未保存也能看），不再依赖已保存配置。
      const { settings, client: probeClient } = buildCandidate(args)
      if (!settings.endpoint) return { ok: false, message: '请先填写 NAS 地址' }
      if (!settings.accessToken) return { ok: false, message: '请先填写访问令牌' }
      try {
        const raw = await probeClient.call({
          socketId: SOCKET.app,
          service: 'app.App',
          method: 'DetailList',
          request: { option: { inst_only: true, need_update_only: false } },
          catalog,
        })
        const value = unwrapOpenCLIResult(raw) || {}
        const briefs = (value.apps || []).map((app) => app.brief || {}).filter((brief) => brief.app_id)
        // DetailList 的 brief 里没有运行状态（只有 install_status），
        // 运行/启用状态要另外问一次 GetAppStatus，否则界面上会全部显示「未运行」。
        let statusMap = {}
        if (briefs.length) {
          try {
            const statusRaw = await probeClient.call({
              socketId: SOCKET.app,
              service: 'app.App',
              method: 'GetAppStatus',
              request: { ids: briefs.map((brief) => brief.app_id) },
              catalog,
            })
            statusMap = (unwrapOpenCLIResult(statusRaw) || {}).status || {}
          } catch {
            statusMap = {}
          }
        }
        const apps = briefs.map((brief) => {
          const names = brief.name_i18n_map || []
          const installed = brief.installed_version && brief.installed_version.version
          const cloud = brief.cloud_version && brief.cloud_version.version
          const state = statusMap[brief.app_id] || {}
          return {
            appId: brief.app_id,
            name: names.find((n) => n.key === 'zh-CN')?.value || names.find((n) => n.key === 'en-US')?.value || brief.app_id,
            installedVersion: installed || '',
            updateAvailable: Boolean(installed && cloud && installed !== cloud),
            running: Boolean(state.is_running),
            enabled: state.is_enable === undefined ? true : Boolean(state.is_enable),
          }
        }).sort((a, b) => Number(b.running) - Number(a.running) || a.name.localeCompare(b.name, 'zh-CN'))
        return { ok: true, apps }
      } catch (error) {
        return { ok: false, message: `读取应用列表失败：${redact(error && error.message)}` }
      }
    },

    unbind: async () => {
      await ensureReady()
      if (secrets) secrets.clear()
      await ctx.storage.setValue('config', { endpoint: '' })
      state.settings = normalizeConfig({}, '')
      rebuild()
      return statusPayload()
    },
  })

  ctx.slots.register({
    name: 'settings',
    component: 'UgreenNasSettings',
    order: 120,
    // 不声明 iconSvg：侧栏与主菜单会回退到 manifest.icon（assets/icon.png，UGOS 官方标志）。
    // 想换成单色线性图标时再补 meta.iconSvg 即可，宿主优先用它。
    meta: { label: '绿联 NAS' },
  })

  log.info(`已注册工具 ugreen_run（可调用 ${Object.keys(METHODS).length} 个已声明方法）`)

  return () => {
    try { if (typeof runDisposer === 'function') runDisposer() } catch { /* ignore */ }
    try { if (client && typeof client.close === 'function') client.close() } catch { /* ignore */ }
    log.debug(`${pluginId} 已卸载`)
  }
}

module.exports = { apply }
module.exports.default = { apply }
