# CHANGELOG

## 0.2.1 — 2026-12-29

- 设置页新增**「使用说明」**，置于页面最前（可折叠）：五条要点覆盖 ①在哪创建访问令牌 ②填完即用（按钮只是验证）
  ③常用说法举例 ④写操作要先切「读写」并确认 ⑤已知限制（个人目录不可写、方法表随插件、新装应用需升级插件）。
- 设置项顺序不变，说明文案与页面位置对应调整（“上面填好”→“下面填好”）。

## 0.2.0 — 2026-12-29

**形态重构：44 个工具 → 1 个 `ugreen_run` 脚本工具。**

- 模型在脚本里用 `nas.call('Service','Method',{...})` 直接调 OpenCLI，`nas.stream` 走流式方法，`nas.schema` 查方法与字段。
- 协议知识下沉到技能 `ugreen-cli`（按需加载），常驻上下文从 5263 字降到 **646 字**；可覆盖方法从 44 个固定操作扩到 **101 个已声明方法**任意组合。
- 新增 `lib/method-permissions.json`：由 NAS 上 8 个应用的 `openapi.json` 合并生成（101 方法 / 70 权限 / read 63·write 22·delete 6·execute 10），是门禁依据；`scripts/build-method-permissions.mjs` 可重新生成。
- 新增 `lib/script-runner.js` + `lib/script-worker.js`：脚本在独立 worker 线程的 `vm` 里跑，只注入 `nas/log/args/Buffer`；超时强杀，结果 >256KB 截断。
- 门禁改为「执行前静态扫描 + 运行时按方法校验」：方法名非字符串字面量、方法未声明、只读模式下的写方法、缺 `confirm` 的写脚本——四种情况**整体拒绝，脚本不执行**（不会跑到一半才问）。
- 设置页槽位补 `meta.iconSvg`（两块硬盘位的线性图标，跟随 currentColor）；原先写的 `meta.icon: 'plug'` 宿主并不消费，已移除。
  配套的宿主改动：`SystemSettings.vue` 里插件设置页侧栏原本写死 `PuzzleCube20Regular`，改为复用主导航的 `PluginNavIcon`（`meta.iconSvg` → `manifest.icon` → 拼图三级回退）。
- 图标改用 **UGOS 官方系统标志**（`assets/icon.png`，260×260，取自 NAS 自带的
  `/ugreen/@appstore/com.ugreen.desktop/www/static/logo-DXFHqPNW.png`）；侧栏 16px 处改用按官方轮廓重画的单色 SVG（四盘位 + 三个指示灯）。
  原先的 `assets/icon.svg`（上游自带）已移除。
- 设置页 UI 全部改用宿主全局注册的 Gd 原语（`GdFormField` / `GdInput` / `GdSelect` / `GdSegmented` /
  `GdSwitch` / `GdInputNumber` / `GdButton` / `GdTag` / `GdAlert` / `GdDivider` / `GdCollapse`），
  不再自绘 input/select/button，颜色与圆角只走 `--gd-*` token；打开设置页时若已存令牌会自动探测一次能力。
- 设置页视觉对齐宿主原生设置页（照 `AppearanceSettings.vue` 的结构复刻）：分组标题在卡片外
  （`text-sm font-semibold`）→ 卡片 `rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden`
  → 行 `px-4 py-3.5 flex justify-between gap-4` + 行间 `border-b`，左列标题/说明、右列固定宽度控件。
- 设置页改为**自动保存**（对齐宿主原生设置页）：去掉「保存」按钮，字段变化防抖 300ms 后落盘，
  标题行显示「保存中… / 已保存 HH:mm:ss」；令牌单独在输入框失焦时保存（避免逐字符写加密文件），
  保存后清空输入并回显脱敏提示。`save` RPC 也改为仅当 endpoint/令牌/访问模式/账号级别变化时才重探能力，
  改超时或白名单不再触发 NAS 往返。
- 访问模式控件改用 `GdViewSwitch`（`只读 / 读写` 两项，带滑动指示器），与宿主侧栏、流式预览等处的视图切换保持同一原语；不再用 `GdSegmented`。
- 操作反馈全部改为**就地显示**：结果文字出现在触发它的按钮左侧（普通灰 / 成功绿 / 失败红，3 秒后自动消失），
  删除页首横幅式 `GdAlert` 与「已装应用」列表块——原来点按钮后提示跑到页面顶部，看起来像另一件事的通知。
- 保留：令牌 AES-256-GCM 加密存储、目录白名单、设置页与 6 个 RPC。

实测：单测 27/27，真机 21/21（读脚本 8 项 + 写链路 5 项 + 门禁 5 项）。
技能 `ugreen-cli` 压缩到 5002 字符（原 7293，-31%）：示例 5 段砍到 2 段、字段表改为「必填 + 常用可选」一列式、非必填字段交给 `nas.schema()` 现查；常驻只占 66 字符的 description。

## 0.1.0 — 2026-12-29

首个版本：从 `BuvkB/dsh-ugreen-nas` v0.4.8（MIT）移植到 GuaDa PluginApi v6。

### 新增

- 60 个工具 / 8 个应用组（files 17、app 8、docker 18、downloads 6、ctl 6、storage 2、tasks 2、search 1），工具定义与参数沿用上游，模型侧描述全中文。
- **保守档工具归并（60 → 44）**：参数同形且风险等级一致的工具合成一个带 `action` 的工具，成员执行逻辑不做改动；合并口径见 `lib/tool-groups.js` 与 `docs/tools.md`。提示词文本 6062 → 5263 字。管理员专属工具（`ugreen_file_quota`）不并入，避免整个只读工具被 `accessLevel=user` 挡掉；实测合并后变长的 `docker_read`、`tasks` 两组已剔除。
- UGOS Pro OpenCLI 协议实现：HTTPS + Bearer + protobuf、手写 varint/zigzag/fixed/map 编解码、UGREENlink ID 与短链解析、最多 5 跳重定向（跨 host 删 Authorization）、keep-alive 连接复用。
- WebSocket 流式帧（`DATA/HALF_CLOSE/STATUS`）用于应用安装/卸载/更新与全局搜索；`ws` 懒加载，缺模块时只影响流式工具。
- 能力探测：8 组各一条最便宜读请求 + 10 分钟缓存 + 并发单飞 + 工具级回退（组探针 403 不连坐同组其他权限的工具）。

### GuaDa 适配（相对上游重写的部分）

- 宿主层从 `apply(ctx, config)` + Cordis 服务改为 GuaDa `apply(ctx)` + `ctx.tools/ctx.rpc/ctx.slots/ctx.storage`。
- **令牌加密存储**：AES-256-GCM + 独立密钥文件 + 原子写，取代上游「宿主设置服务明文」；前端只回 `hasToken` / 尾 4 位。
- **三道门禁**（GuaDa 的 `dangerLevel` 无消费方）：只读模式、目录白名单、高风险工具强制 `confirm: true`。
- 配置默认值除 `mode`（按需求默认只读，上游默认 full）外与上游一致：`allowedRoots` 默认空 = 不做额外目录限制、`timeoutMs` 15000、`rejectUnauthorized` false、`confirmScope` tool、`accessLevel` admin。
- 动态注册（上游 `when`）改为「全部注册 + `execute` 内门禁」，任一工具被拦时给出中文可操作原因。
- Vue 设置页（`settings` 槽位）+ 6 个 RPC：`status / save / test / capabilities / probe_apps / unbind`。
- 配置改动即时生效（重建 client + 强制重探），不依赖重载插件。

### 实测

- DH4300 Plus / UGOS 1.22.1.0022：上游 1.21 基线 catalog 编解码正常。
- 令牌为全权限（`ctlserv.Internal/CreateUser` 直接成功），证实写失败与授权无关。
- **共享文件夹写链路 22/22 全通过**：mkdir → write → read → list → rename → search → delete(文件) → delete(目录，进回收站)。
- **个人文件夹（`/volume1/homes/<用户>`）只读**：`CreateDir/CreateFile/WriteFile/Rename` 均返回 `code 1325`；同账号 OS 层可写、共享目录可写，判定为 UGOS 对个人文件夹的 OpenCLI 写入限制，已在错误文案与设置页里写明。
- 修复固件差异：UGOS 1.22 的 `WriteFile` 对不存在目标返回 `HTTP 500 / Path does not exist`（上游只判 404/1302），导致新建文件永远失败；`isWriteTargetMissing` 已同时接受 500/`grpc_error`。
- 单测 23 个全绿（不联网、不依赖宿主）。
