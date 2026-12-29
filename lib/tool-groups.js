/**
 * DEPRECATED（v0.2.0）：保守档 action 归并层，`index.js` 已不再加载。
 * 保留作为回滚参考；现行实现是单工具 ugreen_run + 脚本。
 */
/**
 * 工具归并（保守档）：把「参数同形、风险等级一致」的多个工具合成一个带 `action` 的工具。
 *
 * 为什么单独一层而不是直接改 lib/tools.js：
 * 上游 60 个工具的 run(args, call) 逻辑是验证过的（含 1302/1325 等固件差异处理），
 * 这里只做「按 action 分发 + 参数并集 + 权限并集」，成员工具的执行体一行不动。
 *
 * 归并口径（保守档）：
 *   1. 成员同组、参数表同形；
 *   2. 成员风险等级一致（全只读，或全写/执行）——GuaDa 的 readOnly 是工具级，
 *      混读会让只读查询在计划模式下被一起拦掉；
 *   3. **管理员专属（admin）的工具不并入**——否则整个工具会被 accessLevel=user 挡掉，
 *      例如 ugreen_file_quota 不并入 ugreen_file_inspect；
 *   4. **文本必须真的变短**：合并后多了一个 action 参数（约 30 字）和 action 说明，
 *      所以只有成员描述本身够长时才划得来。docker_read / ugreen_tasks 实测是净增，
 *      已剔除，成员工具保持独立。
 */

// 这里不 require('./tools.js')：tools.js 会在自身求值末尾调用 groupTools，
// 形成循环依赖。工具权限的取法只有 4 行，直接本地实现。
const toolPermissions = (tool) => (
  Array.isArray(tool && tool.permissions) && tool.permissions.length
    ? tool.permissions
    : tool && tool.permission ? [tool.permission] : []
)

/** action 说明一律短句：这几个字直接进模型上下文，越长越亏。 */
const GROUPS = [
  {
    name: 'ugreen_file_inspect',
    lead: '查看绿联 NAS 文件信息（只读）。action：',
    actions: [
      { action: 'list', from: 'ugreen_file_list', note: '列目录（path 或 rootType）' },
      { action: 'stat', from: 'ugreen_file_stat', note: '查属性（path）' },
      { action: 'read', from: 'ugreen_file_read', note: '读内容（path，单次 ≤1MB）' },
    ],
  },
  {
    name: 'ugreen_docker_container_control',
    lead: '控制 Docker 容器（单个，按 containerId）。action：',
    actions: [
      { action: 'start', from: 'ugreen_docker_start', note: '启动' },
      { action: 'stop', from: 'ugreen_docker_stop', note: '停止' },
      { action: 'restart', from: 'ugreen_docker_restart', note: '重启' },
    ],
  },
  {
    name: 'ugreen_docker_compose_control',
    lead: '控制 Docker Compose 项目（按 name）。action：',
    actions: [
      { action: 'start', from: 'ugreen_docker_compose_start', note: '启动' },
      { action: 'stop', from: 'ugreen_docker_compose_stop', note: '停止' },
      { action: 'restart', from: 'ugreen_docker_compose_restart', note: '重启' },
    ],
  },
  {
    name: 'ugreen_app_power',
    lead: '启动或停用应用（按 appId）。action：',
    actions: [
      { action: 'start', from: 'ugreen_app_start', note: '启动（id）' },
      { action: 'stop', from: 'ugreen_app_stop', note: '停用（id）' },
    ],
  },
  {
    name: 'ugreen_app_package',
    lead: '安装/卸载/更新应用（按 appId 列表）。action：',
    actions: [
      { action: 'install', from: 'ugreen_app_install', note: '安装（ids；noStart 不自动启动）' },
      { action: 'uninstall', from: 'ugreen_app_uninstall', note: '卸载（ids；clean 清理数据）' },
      { action: 'update', from: 'ugreen_app_update', note: '更新（ids）' },
    ],
  },
  {
    name: 'ugreen_download_control',
    lead: '控制下载任务（按 taskIds）。action：',
    actions: [
      { action: 'pause', from: 'ugreen_download_pause', note: '暂停' },
      { action: 'resume', from: 'ugreen_download_resume', note: '恢复' },
      { action: 'retry', from: 'ugreen_download_retry', note: '重试失败任务' },
      { action: 'remove', from: 'ugreen_download_remove', note: '移除任务' },
    ],
  },
  {
    name: 'ugreen_system',
    lead: '查看系统类信息（只读，无参数）。action：',
    actions: [
      { action: 'info', from: 'ugreen_system_info', note: '系统身份与更新' },
      { action: 'hardware', from: 'ugreen_hardware_info', note: '风扇/蜂鸣/CPU/UPS' },
      { action: 'network', from: 'ugreen_network_info', note: '网络与网卡' },
      { action: 'users', from: 'ugreen_user_list', note: '账号与用户组' },
    ],
  },
  {
    name: 'ugreen_storage',
    lead: '查看存储信息（只读，无参数）。action：',
    actions: [
      { action: 'info', from: 'ugreen_storage_info', note: '磁盘/存储池/卷容量与健康' },
      { action: 'smart', from: 'ugreen_storage_smart', note: 'S.M.A.R.T. 详情' },
    ],
  },
]

/** 成员工具的必填参数名（上游用 required: true 标记）。 */
const requiredParams = (tool) => Object.entries(tool.parameters || {})
  .filter(([, spec]) => spec && spec.required === true)
  .map(([key]) => key)

const ACTION_DESCRIPTION = '要执行的操作，必填参数见工具描述'

/**
 * @param {Array<any>} tools 上游 60 个工具
 * @returns {Array<any>} 归并后的工具
 */
function groupTools(tools) {
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  const consumed = new Set()
  const merged = []

  for (const group of GROUPS) {
    const members = group.actions.map((item) => {
      const tool = byName.get(item.from)
      if (!tool) throw new Error(`工具归并失败：找不到 ${item.from}`)
      if (consumed.has(tool.name)) throw new Error(`工具归并失败：${tool.name} 被重复消费`)
      consumed.add(tool.name)
      return { ...item, tool }
    })

    // 参数并集：同名参数保留更详细的描述；除 action 外一律 required:false，
    // 必填性按每个 action 的成员工具声明在运行时校验。
    const parameters = Object.create(null)
    for (const member of members) {
      for (const [key, spec] of Object.entries(member.tool.parameters || {})) {
        const current = parameters[key]
        if (!current || String(spec && spec.description || '').length > String(current.description || '').length) {
          parameters[key] = { ...spec, required: false }
        }
      }
    }
    parameters.action = { type: 'string', enum: members.map((m) => m.action), required: true, description: ACTION_DESCRIPTION }

    const permissions = [...new Set(members.flatMap((m) => toolPermissions(m.tool)))]
    const first = members[0].tool
    const byAction = new Map(members.map((m) => [m.action, m]))

    merged.push({
      name: group.name,
      group: first.group,
      permissions,
      destructive: members.some((m) => m.tool.destructive),
      admin: members.some((m) => m.tool.admin),
      description: group.lead + '\n' + members.map((m) => `- ${m.action}：${m.note}`).join('\n'),
      parameters,
      run: async (args, call) => {
        const action = String(args.action || '')
        const member = byAction.get(action)
        if (!member) {
          throw new Error(`action 无效：${action || '(空)'}；可用值：${members.map((m) => m.action).join('、')}`)
        }
        const missing = requiredParams(member.tool).filter((key) => {
          const value = args[key]
          return value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
        })
        if (missing.length) throw new Error(`action=${action} 缺少必填参数：${missing.join('、')}`)
        return member.tool.run({ ...args, action: undefined }, call)
      },
    })
  }

  const untouched = tools.filter((tool) => !consumed.has(tool.name))
  return [...untouched, ...merged]
}

module.exports = { groupTools, GROUPS }
