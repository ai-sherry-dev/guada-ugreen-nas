---
name: ugreen-cli
description: 绿联 NAS OpenCLI 速查：方法名、必填字段、错误码与脚本范式。调 ugreen_run 前先查。
---

# 绿联 NAS OpenCLI 速查

## 接口

```js
await nas.call('Service', 'Method', { field: v })  // 一元调用，返回解码对象
await nas.stream('Service', 'Method', { ... })     // 流式（应用安装/更新、搜索）
nas.schema('关键字')                                // 查方法 + 完整字段（非必填字段靠它）
nas.guardPath('/volume1/NAS/x')                    // 手动过白名单
log(...)                                            // 调试，回传给模型
```

- 方法名必须写字面量（不能拼接/变量），否则整段脚本被拒。
- 字段用 snake_case（camelCase 也认）；枚举传**完整枚举名**或数字；二进制用 `Buffer.from(...)`。
- 只读模式拒写方法；含写方法的脚本要 `confirm:true`；单次读 ≤1MB，返回 >256KB 被截断。
- 标记：⟨w⟩ 写 ⟨d⟩ 删 ⟨x⟩ 执行（都需 `mode=full` + `confirm`）⟨s⟩ 用 `nas.stream`。

## 路径

- 个人目录 `/volume1/homes/<用户>`：**只读**（写入返回 `1325`）。
- 共享目录 `/volume1/<共享名>`、`/volume2/<共享名>`：可读写。
- `/volume1` 当根被拒（`1301`）；列共享根用 `root_type:3`。

## 文件 `ugidl.filesystem.Filesystem`

| 方法 | 必填 | 常用可选 |
|---|---|---|
| `CategoryOrFileDirList` | `path` 或 `root_type`(2个人 3共享 9标签) | `page` `limit` `sort_type` `reverse` |
| `Stat` | `path` | |
| `ReadFile` | `path` | `offset` `length` |
| `Find` → `GetFindResult` | `root_path[]` `pattern` / `task_id` | `max_depth` `limit` `page` |
| `Du` / `Md5sum` | `path` / `paths` | |
| `CreateDir` ⟨w⟩ | `path` | `make_all` |
| `CreateFile` ⟨w⟩ | `path` `content`(bytes) | `exclusive` |
| `WriteFile` ⟨w⟩ | `path` `content` `mode`=`WRITE_FILE_MODE_OVERWRITE`\|`WRITE_FILE_MODE_APPEND` | `offset` `total_size` |
| `Rename` ⟨w⟩ | `dir` `old_name` `new_name` | |
| `CpMovePath` ⟨w⟩ | `src` `dst_dir` | `type`(true=移动) `overwrite` |
| `DelPath` ⟨d⟩ | `path`(单条) | `forever`(false=回收站) |
| `RecoverFromRecycle` `Chtimes` ⟨w⟩ | `path` | `atime` `mtime` |

`filemgr.Filemgr`：`GetQuota{path}`、`SetQuota{path,quota_gb}`、`getUserTag{value:UID}`、`GetTag{tag_id[],name[]}`、`getFileTag{paths[],user_id}`、`AddTag`/`SetTag`/`AddFileTag`/`DeleteFileTag`/`DeleteTag`。

## 应用 `app.App`

`GetAppStatus{ids[]}`、`DetailList{option{inst_only,need_update_only}}`、`GetAppDetail{app_id}`、`Search{key,installed_only}`、`Start|Stop{app_id}` ⟨x⟩、`InstallStream|UpdateStream{ids[],no_start}` ⟨s,w⟩、`UninstallStream{ids[],clean}` ⟨s,d⟩。

## 存储 / 任务 / 系统

- `storage.Storage/DiskList{value:''}`、`PoolList{}`、`VolumeList{}`、`AllDiskSmartInfo{}`（结果是 `common.SingleString` 里的 **JSON 文本，需再 parse**）。
- `taskserv.TaskManage/GetRunOverview{}`；单指标 `GetCpuMetric` `GetGpuMetric` `GetMemMetric` `GetNetTraffic` `GetDiskMetric` `GetVolumeMetric` `GetServiceResource` `GetProcessResource`（均无字段）。
- `ctlserv.Internal/GetOsIdentity{}`、`GetOsUpdateStatus{}`、`GetUgreenUserList{page,page_size}`、`GetCreatedGroupList{}`；`ctlserv.Hardware/GetFanConfig|GetBeepConfig|GetCpuConfig|GetLedConfig|GetPowerConfig|GetUpsConfig`（无字段）。
- `ctlserv.Network/GetGeneralConfig{}`、`GetIfaceList{value:'all'}`（**必须传 `'all'`**，空串返回空）。

## Docker `docker.Docker`

`ContainerList{container_name?,page_num,page_size}`、`GetContainerLogs{container_id,raw_data}`（**日志可能极大，取尾部**）、`Start|Stop|RestartContainer{container_id}` ⟨x⟩、`GetComposeProjectList{project_name?}`、`GetComposeProjectLogs{project_name}`、`Start|Stop|RestartComposeProject{project_name}` ⟨x⟩、`CreateComposeProject{project_name,project_path,project_content,run_project}` ⟨w⟩、`DeleteComposeProject{project_name,delete_images}` ⟨d⟩、`SearchImage{image_name}`、`ShowLocalImage{}`、`PullImage{image_ref}` ⟨w⟩、`CheckPortOccupiedByContainer{port,protocol}`、`CheckDirUsedByContainer{dir}`、`HasAppUsingDiscreteGPU{gpu_vendor}`、`GetAppUsage{app_ids[]}`、`RebuildContainerApp{app_id}` ⟨x⟩。

## 下载 / 搜索

- `download.DownloadService`：`BatchGetDownloadTask{task_ids[]}`、`CreateDownload{url,save_directory}` ⟨w⟩、`Pause|ResumeDownloadTask{task_ids[]}` ⟨w⟩、`ForceStartFailedDownloadTask{task_ids[]}` ⟨w⟩、`RemoveDownloadTask{task_ids[]}` ⟨d⟩。
- `search.Search`：`CreateTitleStreamTask{query,search_paths[],max_result_count?}` ⟨s⟩ → `{taskId,total,items}`；翻页 `GetTitleTaskResults{task_id,offset,limit}`；`CancelTitleTask`/`RemoveTitleTask{task_id}`。

待定字段一律 `nas.schema('方法关键字')` 现查，别猜。

## 错误码

| 现象 | 含义 |
|---|---|
| `1301 Access not allowed` | 路径不被允许（如 `/volume1` 根） |
| `1302 Path does not exist` | 目标/父目录不存在 |
| `1325 Insufficient permissions` | 令牌缺权限；**或在个人目录下写入** |
| `1365` | 目标已不存在 |
| `1327` / 409 | `CreateFile(exclusive)` 目标已存在 |
| `424 app_not_available` | 对应应用未安装 |
| `500 cardinality violation` | 该方法是流式，改用 `nas.stream` |
| `grpc 7` / 403 | 令牌权限不足 |

## 范式

```js
// 读：并发聚合，只 return 摘要
const [ov, vol] = await Promise.all([
  nas.call('taskserv.TaskManage', 'GetRunOverview', {}),
  nas.call('storage.Storage', 'VolumeList', {}),
])
return { cpu: ov.cpu_used_percent, vols: vol.volumes.map(v => v.info.name + ':' + Math.round(v.info.used / v.info.total * 100) + '%') }

// 写：先确认再执行（含写方法的脚本必须带 confirm:true）
await nas.call('ugidl.filesystem.Filesystem', 'CreateDir', { path: '/volume1/NAS/reports', make_all: true })
await nas.call('ugidl.filesystem.Filesystem', 'CreateFile', { path: '/volume1/NAS/reports/t.txt', content: Buffer.from('hi'), exclusive: true })
return 'ok'
```
