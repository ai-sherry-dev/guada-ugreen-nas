# 工具与脚本 API

插件只注册 **1 个工具** `ugreen_run`：模型写一段 JavaScript，脚本里用注入的 `nas` 直接调 NAS 的 OpenCLI 方法。
协议知识（服务名、方法名、字段、错误码）放在技能 `ugreen-cli` 里**按需加载**，不进常驻上下文。

## 上下文成本对比

| 版本 | 常驻工具 schema | 按需加载 | 能做的事 |
|---|---:|---:|---|
| v0.1（上游 60 工具） | 6062 字 | — | 60 个固定操作 |
| v0.1 保守归并（44 工具） | 5263 字 | — | 44 个（含 action 枚举） |
| **v0.2（本版，单工具 + 脚本）** | **646 字** | skill `ugreen-cli`（5002 字符 ≈ 1.7k tokens，常驻只占 66 字符的 description 行） | **101 个已声明方法任意组合** |

## 可用接口

```js
await nas.call('Service', 'Method', { field: value })   // 一元调用，返回解码后的对象
await nas.stream('Service', 'Method', { ... })          // 服务端流式（应用安装/更新、全局搜索）
nas.schema('关键字')                                     // 查方法与请求/响应字段
nas.guardPath('/volume1/NAS/x')                         // 手动过目录白名单
log('...')                                              // 调试输出，回传给模型
args                                                    // 工具入参对象
```

工具参数：`script`（必填）、`args`（可选入参）、`confirm`（含写方法时必须 `true`）、`timeoutMs`（默认 30000，上限 120000）。
返回值需可 JSON 序列化；超过 256KB 会被截断成摘要 + 预览。

## 三道门禁

| 门禁 | 落点 | 行为 |
|---|---|---|
| 方法白名单 | `lib/method-permissions.json`（101 个方法，来自 NAS 的 `openapi.json`） | 未声明的方法直接拒绝——无法判定读写，fail-closed |
| 只读模式 | `nas.call` 内部（worker） | `mode=readonly` 时 write/delete/execute 方法一律拒绝 |
| 确认 | `ugreen_run` 执行前（主线程静态扫描） | 脚本里出现写/删/执行方法 → 必须 `confirm:true`；方法名不是字符串字面量 → 整体拒绝，一步都不跑 |
| 目录白名单 | `nas.call` 内部对 `path/paths/src/dst_dir/save_directory/search_paths/...` 自动校验 | 越界路径抛错（留空 = 不限制，与上游一致） |

脚本跑在独立 **worker 线程**的 `vm` 上下文里，只注入 `nas / log / args / Buffer / console`，没有 `require / process / fs`；
超时直接 `terminate()` 强杀，不会卡住宿主进程。

## 方法全景（101 个 · 70 项权限）

| 组 | 方法数 | 典型方法 |
|---|---:|---|
| files | 34 | `CategoryOrFileDirList` / `Stat` / `ReadFile` / `CreateFile` / `WriteFile` / `Rename` / `CpMovePath` / `DelPath` / `Find` / `Du` / `GetQuota` / 标签系列 |
| docker | 20 | `ContainerList` / `GetContainerLogs` / `Start|Stop|RestartContainer` / Compose 项目全套 / 镜像搜索与拉取 / 占用检查 |
| ctl | 15 | `GetOsIdentity` / `GetOsUpdateStatus` / `GetUgreenUserList` / `GetCreatedGroupList` / 硬件配置（风扇/蜂鸣/CPU/LED/电源/UPS）/ 网络（总览 + 网卡） |
| app | 9 | `GetAppStatus` / `DetailList` / `GetAppDetail` / `Search` / `InstallStream` / `UninstallStream` / `UpdateStream` / `Start` / `Stop` |
| tasks | 9 | `GetRunOverview` + CPU/GPU/内存/网络/磁盘/卷/服务/进程 8 个指标 |
| downloads | 6 | `BatchGetDownloadTask` / `CreateDownload` / `Pause` / `Resume` / `ForceStartFailedUpdateTask` / `Remove` |
| search | 4 | `CreateTitleStreamTask` / `GetTitleTaskResults` / `CancelTitleTask` / `RemoveTitleTask` |
| storage | 4 | `DiskList` / `PoolList` / `VolumeList` / `AllDiskSmartInfo` |

操作分布：**read 63 / write 22 / delete 6 / execute 10**。

完整清单（方法 → 权限 → 操作类型）在 `lib/method-permissions.json`；给人看的速查表在
`skills/ugreen-cli/SKILL.md`（含字段名、错误码、路径约定、5 段示例脚本）。

## 重新生成方法表

固件升级或新装应用后：

```bash
# NAS 上
tar -czf /tmp/ugreen-openapi.tgz $(find /ugreen/@appstore /volume1/@appstore -maxdepth 2 -name openapi.json)
# 拉到本机解包后
node scripts/build-method-permissions.mjs /path/to/extracted
```

## 验收基线

- 单测 **27/27**（配置/加密/白名单/protobuf/方法表/静态扫描/结果限长/门禁）
- 真机 **21/21**（`scripts/acceptance.mjs`）：8 组能力探测、读脚本 8 项、写链路 5 项（mkdir → createfile → read → rename → delete）、门禁 5 项
