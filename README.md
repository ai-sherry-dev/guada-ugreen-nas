# 绿联 NAS（GuaDa 插件）

把绿联 NAS 的 **UGOS Pro OpenCLI 接口**接进 GuaDa，让模型直接操作 NAS 上的文件、存储、任务指标、Docker、下载与应用。

- 协议：`HTTPS + Bearer 访问令牌 + protobuf`（`https://<NAS>:9443/ugreen/opencli/v1/<socket>/<method>`）
- 能力：**1 个工具 `ugreen_run` + 101 个已声明方法 / 70 项令牌权限**，按令牌实际授权自动降级
  - 模型写一段脚本，脚本里 `nas.call('Service','Method',{...})` 直接调 NAS 的 OpenCLI；协议知识放在技能 `ugreen-cli` 里按需加载（详见 [`docs/tools.md`](docs/tools.md)）
  - 常驻上下文只有 646 字工具描述；历史上先做过「60 工具」和「44 工具（action 归并）」两版，实测合并收益仅 13%，改成脚本路线后常驻开销降到 1/8 且能力覆盖从 44 个固定操作扩到 101 个方法任意组合
- 形态：GuaDa `apiVersion: 6` 外置插件（后端 `index.js` + Vue 设置页），无原生依赖

## 能力矩阵（已声明方法数）

| 组 | 方法数 | 覆盖 |
|---|---:|---|
| `files` | 34 | 列目录、属性、读写、新建/移动/重命名、删除（回收站）、查找、占用、标签、配额 |
| `docker` | 20 | 容器列表/日志/启停/重启、Compose 项目、镜像搜索与拉取、占用检查 |
| `ctl` | 15 | 系统信息、账号与用户组、硬件配置、网络 |
| `app` | 9 | 应用列表、安装/卸载/更新（流式）、启停、详情 |
| `tasks` | 9 | 运行总览 + CPU/GPU/内存/网络/磁盘/卷/服务/进程指标 |
| `downloads` | 6 | 下载任务列表、创建、暂停、恢复、重试、移除 |
| `search` | 4 | 全局检索（流式任务） |
| `storage` | 4 | 磁盘/存储池/卷容量、S.M.A.R.T. |

合计 101 个方法，按 `openapi.json` 的声明做门禁：未声明的方法一律不执行。

## 图标

- `assets/icon.png`（260×260）：**UGOS 官方系统标志**，取自 NAS 自带的 Web 前端资源
  `/ugreen/@appstore/com.ugreen.desktop/www/static/logo-DXFHqPNW.png`（控制面板的 128×128 `logo-6XKJi0P8.png` 是同一枚）。
  四个盘位 + 三个指示灯，用于插件列表、市场与侧栏回退。
- 侧栏里的 16px 单色版本由 `index.js` 的 `NAS_ICON_SVG` 提供（照官方轮廓重画、跟随 `currentColor`），
  因为彩色位图缩到 16px 会糊成一团。

> 该图形是绿联科技的商标，此处仅用于标识"本插件连接绿联 NAS"这一事实，不代表绿联官方出品或背书。

## 安装

**本地安装**（开发期）：

```bat
mklink /J ..\ai_chat\plugins\ugreen-nas D:\AI\guada_plugins\guada-plugin-ugreen-nas
```

然后在 GuaDa 里「设置 → 插件 → 刷新」，或在插件页点启用。
也可以直接用安装器填 `local:D:/AI/guada_plugins/guada-plugin-ugreen-nas`。

## 第一步：创建访问令牌

令牌只能在**绿联云桌面客户端**里创建，NAS 网页控制面板没有入口：

> 个人中心 → 本地账号 → 访问与授权 → 访问令牌 → 新建

- 格式 `ugpoa_v1.<token_id>.<secret>`，**完整值只显示一次**，关掉就再也看不到。
- 按应用分组勾选业务权限；**勾得越少，模型能做的越少**。只想让模型看图/查状态，就只勾读类权限。
- 可设有效期与每分钟请求上限（默认 600 次/分钟、10 并发）。

建议先建两个令牌：一个只读（日常查询），一个读写（需要动文件时临时用）。

## 配置项

| 项 | 默认 | 说明 |
|---|---|---|
| NAS 地址 | — | IP / UGREENlink ID / 短链 / DDNS / 完整 URL；裸 IP 自动补 `https` 与 `9443` |
| 访问令牌 | — | 只上行不回显，加密存本机；输入框留空提交＝保留原令牌 |
| 访问模式 | **只读** | 只读只放行查询类工具；读写才允许写文件、删文件、装应用、动容器 |
| 账号级别 | 管理员 | 普通用户只保留文件、下载、全局搜索 |
| 危险操作确认 | 要求 | 写/删/执行类工具必须带 `confirm: true`，否则拒绝并提示模型先征求同意 |
| 目录白名单 | 空（不限） | 与上游一致：留空不做额外限制；填了则写/删/重命名都必须落在这些前缀下 |

设置页**自动保存**：除令牌外的字段改动后防抖 300ms 落盘；令牌在输入框失焦时保存（保存后清空输入框，只回显尾 4 位）。标题行会显示「保存中… / 已保存 HH:mm:ss」。
| 请求超时 | 15000 ms | 单次 OpenCLI 请求 |
| 校验 HTTPS 证书 | 关 | NAS 自签证书时保持关闭 |

## 安全模型

GuaDa 的 `dangerLevel` 目前没有消费方（不会自动弹审批框），所以三道门禁都在插件内实现：

1. **只读模式**：写/删/执行类工具直接拒绝；
2. **目录白名单**：`write/delete/rename/move/mkdir` 等路径必须过白名单（NAS 令牌的 Files 权限是**账号级**的，能看该账号全部文件，白名单是插件自加的更窄约束）；
3. **confirm**：高风险工具要求 `confirm: true`，模型缺这个参数时的返回会告诉它「先向用户确认」。

令牌侧：

- 不写设置组（`configSchema` 的 password 会明文回显给前端），改存 `<数据目录>/secrets.json` —— **AES-256-GCM 密文 + 独立的 `secret.key`（0600）+ tmp→rename 原子写**；
- 前端只能拿到 `hasToken` 与尾 4 位；错误文案经 `redact()` 抹掉 `ugpoa_v1.…`；
- 解除绑定会删掉本机令牌文件（NAS 端令牌需自行在绿联云里删除）。

> Windows/NTFS 上 `chmod 0600` 不生效，安全性靠加密与密钥分离，不靠权限位。

## 实测记录

| 项 | 值 |
|---|---|
| 机型 / 系统 | DH4300 Plus / UGOS **1.22.1.0022**（aarch64，Debian 12） |
| 描述符基线 | 上游 catalog 基于 UGOS 1.21.0.80330；本机 1.22.1 **实测编解码正常** |
| 令牌 | 用户提供的令牌**确实是全权限**（`ctlserv.Internal/CreateUser` 直接成功），所以写失败不是授权问题 |
| 读链路 | 文件列目录/属性/读取、存储（两卷 + SMART）、任务总览与 CPU 指标、系统信息、网络、Docker 列表、下载列表、应用列表、全局搜索 —— 全通过 |
| 写链路（共享文件夹 `/volume1/NAS`） | **22/22 全通过**：mkdir → write(新建) → read → list → rename → search → delete(文件，进回收站) → delete(目录) |
| 写链路（个人文件夹 `/volume1/homes/<用户>`） | 被 NAS 拒绝：`403 code 1325 Insufficient permissions`。同一账号在 OS 层 `mkdir` 成功、同一批调用在共享文件夹成功，且令牌是全权限，所以这是 **UGOS 对个人文件夹的 OpenCLI 写入限制**，不是本插件的权限判断 |

## 目录约定与固件差异（踩过的坑）

- **个人文件夹只读**：`/volume1/homes/<用户>` 可以列目录、读文件、Stat，但 `CreateDir`/`CreateFile`/`WriteFile`/`Rename` 都会返回 `code 1325`；共享文件夹（`/volume1/<共享名>`、`/volume2/<共享名>`）下写、改、删（含回收站）全部正常。这是 NAS 侧限制，与令牌权限、与插件的目录白名单都无关。
- 个人目录是 **`/volume1/homes/<用户名>`**，`/home/<用户名>` 在这台机器上不存在（`Path does not exist` 或权限不足）。
- `/volume1` 作为根路径会被 Files 服务拒绝（`1301 Access not allowed`）。
- `Readdir` 是 server-streaming，用 unary 调会 500；列目录用 `CategoryOrFileDirList`（工具里已经这么实现）。
- **`WriteFile` 对不存在的目标在 1.22 上返回 HTTP 500 + `Path does not exist`**（不是上游记录的 404 + 1302）。插件的「不存在则改走 `CreateFile`」判断已扩展为同时接受 500/`grpc_error`，否则新建文件永远失败。
- `DelPath` 只接受单个 `path` 字段；批量删除由工具逐条调用实现。

## 故障排查

| 现象 | 原因 / 处理 |
|---|---|
| `401 unauthorized` | 令牌错/过期/被删，或没用 `Authorization: Bearer` 头 |
| `403` / `grpc_7` | 令牌缺对应权限，按返回里点名的权限去绿联云补勾 |
| `code 1325 Insufficient permissions` | 写类权限没勾（`filemgr_create_dir` / `filemgr_upload` / `filemgr_delete` …） |
| `code 1302 Path does not exist` | 父目录不存在；先 `ugreen_file_mkdir` 建目录 |
| `code 1365 The file or directory does not exist` | 目标已不在（可能刚被删） |
| `424 app_not_available` | 对应应用没装：Docker→`com.ugreen.docker`，下载→`com.ugreen.downloadmgr` |
| `500 / grpc 13` | 请求体字段不匹配：catalog 与固件漂移，按下面重抽描述符 |
| `decode_failed` | 同上 |
| 连接超时 | 地址加端口、证书校验、防火墙；远程访问用 UGREENlink ID 走 P2P |

## 固件升级后重抽描述符

`lib/catalog.json`（约 960 KB）是从 NAS 上的 Go 服务二进制里提取的 protobuf 描述符，固件升级后可能漂移：

```bash
# 需要 Go 1.23；把 NAS 上的服务二进制拷到本机
# 路径：/ugreen/@appstore/<app>/sbin/*_serv、/volume1/@appstore/com.ugreen.docker|downloadmgr/...
go run scripts/extract-descriptors.go /path/to/filemgr_serv > lib/catalog-filemgr.json
go run scripts/extract-descriptors.go /path/to/docker_serv  > lib/catalog-docker_serv.json
# … 其余应用同理，然后合并
node scripts/build-catalog.mjs   # → lib/catalog.json
```

（`scripts/` 下的 Go 脚本来自上游 MIT 项目，未随 npm 分发。）

## 开发

```bash
node --test test/*.test.js        # 23 个单测，不联网、不依赖宿主
node --check index.js             # 语法检查
npm --prefix frontend install && npm --prefix frontend run build   # 设置页 → frontend/dist
NAS_TOKEN_FILE=./token.txt node scripts/acceptance.mjs             # 真机验收（写操作只在测试目录内）
```

改了 `index.js` 后在宿主里 `POST /api/v1/plugins/reload/ugreen-nas`，或插件页点「重载」。

## 已知限制

- 文件读取单次 ≤ 1 MB；**没有**上传分片、断点续传、下载到本地（上游 `Filemgr/UploadFile` multipart 与 `DownloadFile` 尚未实现）。
- append 非原子（读旧内容 + 全量重写），旧文件 > 8 MB 会直接报错。
- 令牌权限即工具能力；没勾的权限，调用时会明确提示缺哪项。

## 许可证

- 代码：MIT，移植自 [`BuvkB/dsh-ugreen-nas`](https://github.com/BuvkB/dsh-ugreen-nas) v0.4.8（MIT，Copyright (c) 2026 BuvkB），已按 GuaDa PluginApi v6 重写宿主层、加密存储与设置页。
- `lib/catalog.json`：从绿联闭源二进制中提取的描述符数据，**MIT 不覆盖这部分**。内部使用无碍；对外分发/商用前请自行评估授权风险。
