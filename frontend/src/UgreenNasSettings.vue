<script setup>
/**
 * 绿联 NAS 设置页（宿主 settings 槽位）。
 *
 * 结构与外观对齐宿主「外观 / 通用」等原生设置页：
 *   分组标题在卡片外（text-sm font-semibold）→ 卡片 rounded-xl + border + bg-(--gd-color-surface)
 *   → 行 px-4 py-3.5 flex items-center justify-between gap-4，行间 border-b，末行不加。
 * 左列 = 标题（text-base）+ 说明（text-xs），右列 = 控件（shrink-0 固定宽度）。
 *
 * 控件全部使用宿主全局注册的 Gd 原语，不自绘 input/select/button。
 * 令牌只上行不回显：已保存时显示「••••尾4位」，输入框留空提交 = 保留原令牌。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue'

const props = defineProps({
  pluginId: { type: String, default: 'ugreen-nas' },
  host: { type: Object, default: null },
})

const shared = typeof window !== 'undefined' ? window.__GuaDaShared__ : null

function rpc(method, args) {
  const host = props.host
  if (host && typeof host.call === 'function') return host.call(props.pluginId, method, args)
  const base = shared && shared.pluginApi
  if (base && typeof base.call === 'function') return base.call(props.pluginId, method, args)
  return Promise.reject(new Error('宿主 RPC 不可用'))
}

const status = ref(null)
const busy = ref('')
const openPanels = ref([])

// 「读取已装应用」的结果用弹窗展示（数量没有信息量，列表才有）
const appsDialogOpen = ref(false)
const installedApps = ref([])

/**
 * 就地反馈：所有操作结果都显示在触发它的那一行里（按钮左侧一小段文字），
 * 不再用页首的横幅提示——离操作点太远，看起来像另一件事的通知。
 * kind: '' | 'muted' | 'success' | 'error'
 */
const feedback = ref({ kind: '', text: '' })
let feedbackTimer = 0
function setFeedback(kind, text, ttl = 0) {
  feedback.value = { kind, text }
  window.clearTimeout(feedbackTimer)
  if (ttl) {
    feedbackTimer = window.setTimeout(() => {
      if (feedback.value.text === text) feedback.value = { kind: '', text: '' }
    }, ttl)
  }
}

// ── 自动保存（对齐宿主设置页：防抖 300ms，无「保存」按钮）──
const saveState = ref('idle') // idle | saving | saved | error
const savedAt = ref('')
const savedSnapshot = ref('')
let hydrating = false
let saveTimer = 0

const form = reactive({
  endpoint: '',
  token: '',
  mode: 'readonly',
  accessLevel: 'admin',
  confirmMode: 'ask',
  allowedRootsText: '',
  timeoutMs: 15000,
  rejectUnauthorized: false,
})

const MODE_ITEMS = [
  { label: '只读', value: 'readonly' },
  { label: '读写', value: 'full' },
]
const LEVEL_OPTIONS = [
  { label: '管理员账号', value: 'admin' },
  { label: '普通用户', value: 'user' },
]
const CONFIRM_OPTIONS = [
  { label: '要求确认', value: 'ask' },
  { label: '不要求', value: 'off' },
]

const authState = computed(() => (status.value && status.value.capabilities && status.value.capabilities.auth) || 'unknown')
const authTag = computed(() => {
  const map = {
    ok: { type: 'success', text: '令牌可用' },
    invalid: { type: 'danger', text: '令牌无效' },
    unconfigured: { type: 'info', text: '未配置' },
    unknown: { type: 'warning', text: '未探测' },
  }
  return map[authState.value] || map.unknown
})

const groupState = computed(() => {
  const caps = status.value && status.value.capabilities
  const grants = (caps && caps.groups) || {}
  return ((status.value && status.value.groups) || []).map((group) => {
    const state = grants[group.id] || 'unknown'
    return {
      ...group,
      state,
      tagType: state === 'granted' ? 'success' : state === 'denied' ? 'danger' : 'info',
      stateText: state === 'granted' ? '可用' : state === 'denied' ? '未授权' : '未知',
    }
  })
})

const methodSummary = computed(() => (status.value && status.value.methods) || { total: 0, permissions: 0, byOperation: {}, byGroup: [] })
const operationRows = computed(() => {
  const labels = { read: '只读', write: '写入', delete: '删除', execute: '执行' }
  const types = { read: 'success', write: 'warning', delete: 'danger', execute: 'warning' }
  return Object.entries(methodSummary.value.byOperation || {}).map(([key, count]) => ({
    key, label: labels[key] || key, count, type: types[key] || 'info',
  }))
})



function applyStatus(next) {
  if (!next) return
  hydrating = true
  status.value = next
  form.endpoint = next.endpoint || next.suggestedEndpoint || ''
  form.mode = next.mode || 'readonly'
  form.accessLevel = next.accessLevel || 'admin'
  form.confirmMode = next.confirmMode || 'ask'
  form.allowedRootsText = (next.allowedRoots || []).join('\n')
  form.timeoutMs = next.timeoutMs || 15000
  form.rejectUnauthorized = Boolean(next.rejectUnauthorized)
  form.token = ''
  savedSnapshot.value = JSON.stringify(payload())
  saveState.value = 'idle'
  // 允许 watcher 的下一轮 tick 先跑完再解除静默
  window.setTimeout(() => { hydrating = false }, 0)
}

async function load() {
  busy.value = 'load'
  try {
    const next = await rpc('status')
    applyStatus(next)
    const caps = next && next.capabilities
    if (next && next.hasToken && (!caps || caps.auth === 'unknown')) {
      const probed = await rpc('capabilities', { useSaved: true })
      if (status.value) status.value.capabilities = probed
    }
  } catch (e) {
    setFeedback('error', `读取配置失败：${e && e.message ? e.message : e}`)
  } finally {
    busy.value = ''
  }
}

function payload() {
  return {
    endpoint: form.endpoint,
    mode: form.mode,
    accessLevel: form.accessLevel,
    confirmMode: form.confirmMode,
    allowedRoots: form.allowedRootsText.split(/\r?\n/).map((v) => v.trim()).filter(Boolean),
    timeoutMs: Number(form.timeoutMs) || 15000,
    rejectUnauthorized: form.rejectUnauthorized,
    ...(form.token ? { token: form.token } : {}),
  }
}

/** 真正落盘：交互反馈就地显示在「连接操作」行里。 */
async function doSave({ withToken = false } = {}) {
  const body = payload()
  if (!withToken) delete body.token
  const snapshot = JSON.stringify(body)
  if (!withToken && snapshot === savedSnapshot.value) {
    saveState.value = 'saved'
    return
  }
  saveState.value = 'saving'
  setFeedback('muted', '保存中…')
  try {
    applyStatus(await rpc('save', body))
    saveState.value = 'saved'
    savedAt.value = new Date().toLocaleTimeString('zh-CN', { hour12: false })
    setFeedback('muted', `已保存 ${savedAt.value}`, 2600)
  } catch (e) {
    saveState.value = 'error'
    setFeedback('error', `保存失败：${e && e.message ? e.message : e}`)
  }
}

/** 防抖 300ms（与宿主设置页一致）。 */
function scheduleSave() {
  if (hydrating) return
  if (JSON.stringify(payload()) === savedSnapshot.value) return
  saveState.value = 'saving'
  window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => { void doSave() }, 300)
}

// 监听可持久化字段自动保存；令牌单独在失焦时保存（避免逐字符写加密文件）
watch(
  () => [form.endpoint, form.mode, form.accessLevel, form.confirmMode, form.allowedRootsText, form.timeoutMs, form.rejectUnauthorized],
  () => scheduleSave(),
)

/** 令牌输入框失焦：有内容才保存，保存后清空并回显脱敏提示。 */
async function flushToken() {
  const token = String(form.token || '').trim()
  if (!token) return
  await doSave({ withToken: true })
}

async function testCustom() {
  busy.value = 'test'
  setFeedback('muted', '测试中…')
  try {
    const result = await rpc('test', { endpoint: form.endpoint, token: form.token || undefined })
    setFeedback(result && result.ok ? 'success' : 'error', (result && result.message) || '测试失败')
  } catch (e) {
    setFeedback('error', e && e.message ? e.message : String(e))
  } finally {
    busy.value = ''
  }
}

async function reprobe() {
  busy.value = 'probe'
  setFeedback('muted', '探测中…')
  try {
    const caps = await rpc('capabilities', { useSaved: true })
    if (status.value) status.value.capabilities = caps
    const granted = Object.values((caps && caps.groups) || {}).filter((v) => v === 'granted').length
    setFeedback('success', `已刷新能力：${granted}/8 组可用`, 3000)
  } catch (e) {
    setFeedback('error', e && e.message ? e.message : String(e))
  } finally {
    busy.value = ''
  }
}

async function probeApps() {
  busy.value = 'apps'
  setFeedback('muted', '读取中…')
  try {
    // 与「测试连接」一致：带表单当前值，未保存也能读
    const result = await rpc('probe_apps', { endpoint: form.endpoint, token: form.token || undefined })
    if (result && result.ok) {
      installedApps.value = (result.apps || []).map((app) => ({
        appId: app.appId,
        name: app.name || app.appId,
        version: app.installedVersion || '',
        running: Boolean(app.running),
        updateAvailable: Boolean(app.updateAvailable),
      }))
      appsDialogOpen.value = true
      setFeedback('success', `已读取 ${installedApps.value.length} 个已装应用`, 2600)
    } else {
      setFeedback('error', (result && result.message) || '读取应用列表失败')
    }
  } catch (e) {
    setFeedback('error', e && e.message ? e.message : String(e))
  } finally {
    busy.value = ''
  }
}

async function unbind() {
  if (typeof window !== 'undefined' && !window.confirm('解除绑定会删除本机保存的访问令牌，确定吗？')) return
  busy.value = 'unbind'
  try {
    applyStatus(await rpc('unbind'))
    setFeedback('muted', '已解除绑定', 2600)
  } catch (e) {
    setFeedback('error', e && e.message ? e.message : String(e))
  } finally {
    busy.value = ''
  }
}

onMounted(load)
</script>

<template>
  <div class="space-y-8">
    <!-- 使用说明（放最前：先看怎么用，再配参数） -->
    <div>
      <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">使用说明</h3>
      <GdCollapse v-model="openPanels" name="usage">
        <template #title>
          <span class="text-sm text-gray-900 dark:text-[#e8e9ed]">怎么开始、怎么用、有哪些限制</span>
        </template>
        <div class="flex flex-col gap-2 text-xs leading-relaxed text-gray-500 dark:text-[#8b8d95]">
          <p class="m-0">
            <span class="text-gray-900 dark:text-[#e8e9ed]">① 拿到令牌</span>：绿联云桌面客户端 → 个人中心 → 本地账号 →
            访问与授权 → 访问令牌。按应用分组勾选权限，勾得越少模型能做的越少；完整值只显示一次。
          </p>
          <p class="m-0">
            <span class="text-gray-900 dark:text-[#e8e9ed]">② 填完即可用</span>：下面填好地址与令牌（失焦自动保存）后，
            回对话直接说需求即可，不需要再点任何按钮。「测试连接」「读取已装应用」只是验证手段。
          </p>
          <p class="m-0">
            <span class="text-gray-900 dark:text-[#e8e9ed]">③ 常用说法</span>：「看下 /volume1/NAS 有什么，按大小排前 5」
            「列出正在跑的容器，给我最近 50 行日志」「volume1 快满了吗」。模型会先查技能
            <code>ugreen-cli</code> 的方法与字段，再执行脚本。
          </p>
          <p class="m-0">
            <span class="text-gray-900 dark:text-[#e8e9ed]">④ 要写入先切读写</span>：默认只读只放行查询；写文件、装应用、
            动容器需要把访问模式切到「读写」，且脚本带 confirm 时模型会先征求你同意。
          </p>
          <p class="m-0">
            <span class="text-gray-900 dark:text-[#e8e9ed]">⑤ 已知限制</span>：UGOS 不允许通过 OpenCLI 写个人文件夹
            （/volume1/homes/&lt;用户&gt;），写文件请用共享目录；方法表随插件打包（101 个已声明方法 / 70 项权限），
            令牌没勾的权限调用时会被拒绝并指出缺哪项；NAS 新装应用后需插件更新到含其方法表的版本才能调用。
          </p>
        </div>
      </GdCollapse>
    </div>

    <!-- 概览 -->
    <div>
      <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">绿联 NAS（UGOS Pro）</h3>
      <div class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden">
        <div class="px-4 py-3.5 flex items-center justify-between gap-4">
          <div class="flex flex-col gap-1 min-w-0">
            <span class="text-base text-gray-900 dark:text-[#e8e9ed]">连接状态</span>
            <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
              通过访问令牌调用 OpenCLI；模型用一个 <code>ugreen_run</code> 工具写脚本直接调方法，令牌只在本机加密保存
            </span>
          </div>
          <div class="shrink-0 flex items-center gap-3">
            <GdTag :type="authTag.type" size="small">{{ authTag.text }}</GdTag>
            <GdButton size="small" :loading="busy === 'probe'" @click="reprobe">重新探测</GdButton>
          </div>
        </div>
      </div>
    </div>

    <!-- 连接 -->
    <div>
      <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">连接</h3>
      <div class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden">
        <div class="px-4 py-3.5 flex items-center justify-between gap-4 border-b border-gray-100 dark:border-[#2e3035]">
          <div class="flex flex-col gap-1 min-w-0">
            <span class="text-base text-gray-900 dark:text-[#e8e9ed]">NAS 地址</span>
            <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
              支持 IP、UGREENlink ID / 短链、DDNS 或完整 URL；裸 IP 自动补 https 与 9443 端口
            </span>
          </div>
          <div class="shrink-0" style="width: 320px">
            <GdInput v-model="form.endpoint" :placeholder="(status && status.suggestedEndpoint) || 'https://192.168.1.10:9443'" clearable />
          </div>
        </div>

        <div class="px-4 py-3.5 flex items-center justify-between gap-4 border-b border-gray-100 dark:border-[#2e3035]">
          <div class="flex flex-col gap-1 min-w-0">
            <span class="text-base text-gray-900 dark:text-[#e8e9ed]">访问令牌</span>
            <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
              绿联云桌面客户端 → 个人中心 → 本地账号 → 访问与授权 → 访问令牌；完整值只显示一次，留空表示保留原令牌
            </span>
          </div>
          <div class="shrink-0" style="width: 320px">
            <GdInput
              v-model="form.token"
              type="password"
              show-password
              autocomplete="off"
              :placeholder="status && status.hasToken ? `已保存 ••••${status.tokenHint}（留空则保留）` : 'ugpoa_v1.…'"
              @blur="flushToken"
            />
          </div>
        </div>

        <div class="px-4 py-3.5 flex items-center justify-between gap-4">
          <div class="flex flex-col gap-1 min-w-0">
            <span class="text-base text-gray-900 dark:text-[#e8e9ed]">连接操作</span>
            <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
              上方各项修改后自动保存（令牌在输入框失焦时保存）；测试连接使用当前表单值
            </span>
          </div>
          <div class="shrink-0 flex items-center gap-3">
            <!-- 就地反馈：操作结果显示在触发它的按钮左侧 -->
            <span
              v-if="feedback.text"
              class="text-xs max-w-[260px] truncate"
              :class="feedback.kind === 'error'
                ? 'text-[var(--gd-color-danger)]'
                : feedback.kind === 'success' ? 'text-[#2ea121]' : 'text-gray-500 dark:text-[#8b8d95]'"
              :title="feedback.text"
            >{{ feedback.text }}</span>
            <GdButton :loading="busy === 'test'" @click="testCustom">测试连接</GdButton>
            <GdButton :loading="busy === 'apps'" @click="probeApps">读取已装应用</GdButton>
            <GdButton type="danger" plain :loading="busy === 'unbind'" @click="unbind">解除绑定</GdButton>
          </div>
        </div>
      </div>
    </div>

    <!-- 安全策略 -->
    <div>
      <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">安全策略</h3>
      <div class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden">
        <div class="px-4 py-3.5 flex items-center justify-between gap-4 border-b border-gray-100 dark:border-[#2e3035]">
          <div class="flex flex-col gap-1 min-w-0">
            <span class="text-base text-gray-900 dark:text-[#e8e9ed]">访问模式</span>
            <span class="text-xs text-gray-500 dark:text-[#8b8d95]">只读只放行查询类方法；读写才允许写文件、删文件、装应用、动容器</span>
          </div>
          <div class="shrink-0">
            <GdViewSwitch v-model="form.mode" :items="MODE_ITEMS" />
          </div>
        </div>

        <div class="px-4 py-3.5 flex items-center justify-between gap-4 border-b border-gray-100 dark:border-[#2e3035]">
          <div class="flex flex-col gap-1 min-w-0">
            <span class="text-base text-gray-900 dark:text-[#e8e9ed]">账号级别</span>
            <span class="text-xs text-gray-500 dark:text-[#8b8d95]">普通用户只保留文件、下载、全局搜索三组</span>
          </div>
          <div class="shrink-0" style="width: 208px">
            <GdSelect v-model="form.accessLevel" :options="LEVEL_OPTIONS" />
          </div>
        </div>

        <div class="px-4 py-3.5 flex items-center justify-between gap-4 border-b border-gray-100 dark:border-[#2e3035]">
          <div class="flex flex-col gap-1 min-w-0">
            <span class="text-base text-gray-900 dark:text-[#e8e9ed]">危险操作确认</span>
            <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
              宿主不会自动弹审批框，确认由插件在工具层强制：脚本含写方法而缺 confirm 时整体拒绝执行
            </span>
          </div>
          <div class="shrink-0" style="width: 208px">
            <GdSelect v-model="form.confirmMode" :options="CONFIRM_OPTIONS" />
          </div>
        </div>

        <div class="px-4 py-3.5 flex items-center justify-between gap-4 border-b border-gray-100 dark:border-[#2e3035]">
          <div class="flex flex-col gap-1 min-w-0">
            <span class="text-base text-gray-900 dark:text-[#e8e9ed]">请求超时</span>
            <span class="text-xs text-gray-500 dark:text-[#8b8d95]">单次 OpenCLI 请求超时（毫秒）</span>
          </div>
          <div class="shrink-0" style="width: 160px">
            <GdInputNumber v-model="form.timeoutMs" :min="1000" :step="1000" />
          </div>
        </div>

        <div class="px-4 py-3.5 flex items-center justify-between gap-4 border-b border-gray-100 dark:border-[#2e3035]">
          <div class="flex flex-col gap-1 min-w-0">
            <span class="text-base text-gray-900 dark:text-[#e8e9ed]">校验 HTTPS 证书</span>
            <span class="text-xs text-gray-500 dark:text-[#8b8d95]">NAS 使用自签证书时保持关闭</span>
          </div>
          <div class="shrink-0">
            <GdSwitch v-model="form.rejectUnauthorized" />
          </div>
        </div>

        <div class="px-4 py-3.5 flex items-start justify-between gap-4">
          <div class="flex flex-col gap-1 min-w-0">
            <span class="text-base text-gray-900 dark:text-[#e8e9ed]">目录白名单</span>
            <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
              每行一个绝对路径，写/删/重命名都要落在这些前缀下；留空 = 不额外限制。<br />
              另注：UGOS 不允许通过 OpenCLI 写个人文件夹（/volume1/homes/&lt;用户&gt;），写文件请用共享目录。
            </span>
          </div>
          <div class="shrink-0" style="width: 320px">
            <GdInput v-model="form.allowedRootsText" type="textarea" :rows="4" placeholder="/volume1/NAS" />
          </div>
        </div>
      </div>
    </div>

    <!-- 令牌能力 -->
    <div>
      <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">令牌能力</h3>
      <div class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden">
        <div class="px-4 py-3.5 flex items-start justify-between gap-4">
          <div class="flex flex-col gap-1 min-w-0">
            <span class="text-base text-gray-900 dark:text-[#e8e9ed]">分组授权</span>
            <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
              每组由一条最便宜的读请求探测推断；未授权不代表方法被隐藏，调用时会指出缺失的权限名
            </span>
          </div>
          <div class="shrink-0 flex flex-wrap justify-end gap-2" style="max-width: 420px">
            <GdTag v-for="group in groupState" :key="group.id" :type="group.tagType" effect="light" size="small">
              {{ group.label }} · {{ group.stateText }}
            </GdTag>
          </div>
        </div>
      </div>
    </div>

    <!-- 可调用方法 -->
    <div>
      <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">可调用方法</h3>
      <GdCollapse v-model="openPanels" name="methods">
        <template #title>
          <span class="text-sm text-gray-900 dark:text-[#e8e9ed]">
            {{ methodSummary.total }} 个方法 · {{ methodSummary.permissions }} 项权限
          </span>
          <GdTag v-for="row in operationRows" :key="row.key" :type="row.type" effect="light" size="small">
            {{ row.label }} {{ row.count }}
          </GdTag>
        </template>
        <div class="flex flex-col gap-2">
          <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
            模型通过 <code>ugreen_run</code> 执行脚本，脚本里用 <code>nas.call('Service','Method',{...})</code> 调用；
            未在 NAS <code>openapi.json</code> 声明的方法一律拒绝。速查见技能 <code>ugreen-cli</code>。
          </span>
          <div class="flex flex-col">
            <div
              v-for="group in methodSummary.byGroup"
              :key="group.group"
              class="flex items-center justify-between gap-4 py-2 border-b border-gray-100 dark:border-[#2e3035] last:border-b-0"
            >
              <span class="text-sm text-gray-900 dark:text-[#e8e9ed]">{{ group.label }}</span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ group.count }} 个方法</span>
            </div>
          </div>
        </div>
      </GdCollapse>
    </div>
    <!-- 已装应用弹窗：只报数量没有信息量，这里给完整清单；滚动交给 GdDialog 自带的 body -->
    <GdDialog v-model="appsDialogOpen" :title="`已装应用（${installedApps.length}）`" size="md">
      <div class="flex flex-col">
        <div
          v-for="app in installedApps"
          :key="app.appId"
          class="flex items-center justify-between gap-4 py-2 border-b border-gray-100 dark:border-[#2e3035] last:border-b-0"
        >
          <div class="flex flex-col gap-1 min-w-0">
            <span class="text-sm text-gray-900 dark:text-[#e8e9ed] truncate">{{ app.name }}</span>
            <span class="text-xs text-gray-500 dark:text-[#8b8d95] truncate">{{ app.appId }}</span>
          </div>
          <div class="shrink-0 flex items-center gap-2">
            <span v-if="app.version" class="text-xs text-gray-500 dark:text-[#8b8d95]">v{{ app.version }}</span>
            <!-- 只对异常打标：本机 21 个应用全部运行中，逐个标「运行中」只是噪音 -->
            <GdTag v-if="app.updateAvailable" type="warning" effect="light" size="small">有更新</GdTag>
            <GdTag v-if="!app.running" type="info" effect="light" size="small">未运行</GdTag>
          </div>
        </div>
      </div>
      <template #footer>
        <GdButton @click="appsDialogOpen = false">关闭</GdButton>
      </template>
    </GdDialog>
  </div>
</template>

<style scoped>
/* 宿主会无条件 link 到 <Component>.css，保留一个 scoped 块让产物存在（否则 404）。
   只补宿主原生设置页里没有的元素：说明文字里的行内代码。 */
code {
  padding: 1px 4px;
  border-radius: 4px;
  font-size: 11px;
  background: var(--gd-color-fill-secondary, rgba(0, 0, 0, 0.06));
  color: var(--gd-color-text, inherit);
}
</style>
