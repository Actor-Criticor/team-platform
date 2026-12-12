# CR-003：teamd 卡死修复（监听自激 + 状态接口重扫）

- 提出：用户实机反馈「7788 有进程在听但不响应任何 HTTP、单核 100%、30 个 CloseWait」
- 状态：已实现并实机验证
- 影响：`packages/platform/file.ts`、`packages/core/workstate.ts`、`packages/core/submit.ts`、
  `apps/teamd/http.ts`、`plugin/lib/{util,tools,teamd,hub}.js`、`plugin/index.js`、`plugin/client.js`、`apps/web/app.js`

## 1. 现象

- teamd 进程活着、端口在听，但 `/api/status`、`/api/health` 全部超时
- 单核持续 100%，工作集不断增长，客户端连接堆成 CloseWait
- 面板显示 `running: true` / `healthy: false`
- 数据没坏：`.team/project.json` 与数据库都在，WAL 已停止增长

## 2. 根因（两个独立缺陷叠加）

### 2.1 文件监听自激循环

`watchTree(root, cb)` 递归监听整个工作区，**不过滤 `.team/`**。而
`WorkstateTracker.refresh()` 每轮都会把结果写进 `<工作区>/.team/team.db`，
于是形成闭环：

```
监听触发 → refresh() → 写 .team/team.db → 再次触发监听 → 再 refresh() → …
```

每轮还要全量遍历并哈希整个工作副本，CPU 直接打满。

### 2.2 `/api/status` 每次请求都做全量重扫

`SubmitService.listChanges()` 第一行是 `this.tracker.refresh()`。而
`/api/status` 的 `buildStatus()` 会调 `listChanges()`。面板与工作台又是**轮询**的
（面板 2s、工作台 5s），于是：

```
轮询 → 全量扫盘 + 逐文件哈希 + CAS 入库 + 万行写库 → 响应变慢 → 请求堆积 → 更卡
```

CPU profile 的调用栈是决定性证据：

```
23138x  listChanges@submit.ts  ←  buildStatus@http.ts  ←  /api/status
 5765x  buildRuntime@main.ts（启动时一次，正常）
```

在 10057 个文件、122MB 的工作区上，一次 `listChanges()` 要 ~680ms；
第一次还要把 1 万个变更逐条做 diff 统计。

## 3. 修复

| 修复 | 做法 | 为什么 |
| --- | --- | --- |
| 监听忽略内部目录 | `watchTree` 新增 `ignore`（按路径段匹配，默认 `DEFAULT_IGNORE`）；轮询回退的 `snapshotSignature` 同样忽略 | 切断自激闭环 |
| 状态读取不重扫 | `listChanges()` / `preview()` 只读缓存，**不再调 `tracker.refresh()`**；缓存由监听器（400ms 防抖）维护 | 轮询不再引发全量扫描 |
| diff 统计记忆化 | `SubmitService` 内按 `(baseHash, hash)` 缓存增删行数（上限 2 万条，超了清空） | 避免每轮从 CAS 重读上万个文件 |
| 扫描加指纹缓存 | `scanWorkingCopy(root, hashCache)`：`size + mtime` 没变的文件直接复用上一轮哈希 | 几千文件的刷新从秒级降到亚秒级 |
| 轻量探活 | `probeTeamd()` 改用 `/api/health`；`/api/health` 补齐 `workspaceDir / projectId / projectName / memberId / displayName / baselineSnapshotId` | `/api/status` 是"给工作台看的一屏"，不配当心跳 |
| 状态接口限量 | `/api/status` 的 `changes` 最多 200 条，另给 `changesTotal`；`/workstate` 支持 `limit` 并返回 `total/truncated`；工作台显示"共 N 个（只显示前 M 个）" | 万级变更整表序列化一次几百毫秒，且界面根本展示不了 |
| 面板降频 + 显示 Hub | 客户端轮询 2s → 5s；状态里增加 `hub`，运行态显示"同步中转运行中/未运行" | 减少无谓压力，并让"同步断了"可见 |
| Hub 跟平台同生共死 | 新增 `plugin/lib/hub.js`，开关打开时一并拉起 Hub（优先接管已运行的），关闭时一并停止 | 之前只起 teamd，Hub 不跑 → 同步永远 disconnected |

## 4. 实机验证（真实工作区 `D:\Desktop\DSH_work\AI协作共享平台`，10057 文件 / 122MB）

| 指标 | 修复前 | 修复后 |
| --- | --- | --- |
| `/api/status` 单次延迟 | 680ms（且随轮询越堆越慢） | ~56–80ms |
| `/api/health` 单次延迟 | 与 status 同级 | 10–14ms |
| 连续轮询 10 次的 CPU | 单核 100% | 0.56s / 10s |
| 启动到可服务 | 十几秒且不稳定 | 3s |
| 同步状态 | disconnected（Hub 没起） | connected |

## 5. 回归测试

| 文件 | 守什么 |
| --- | --- |
| `tests/unit/watch-ignore.test.ts` | 写 `.team/` 不触发回调；回调里写 `.team/` 不形成自激；普通文件仍触发；嵌套 `.team` 也忽略 |
| `tests/unit/status-cheap.test.ts` | `listChanges()` 不调 `tracker.refresh()`；diff 统计有记忆、不重复读 CAS；`preview()` 同样不重扫 |

## 6. 遗留

- 工作区里如果有大量"不该进项目"的目录（例如 `research/repos` 这种下载来的参考源码），
  会被整体当作项目文件扫描、入库、同步。当前没有忽略清单（`.teamignore`）。
  **建议把工作区选成真正的项目目录**，而不是仓库根。
- Hub 的事件只存在内存里：Hub 重启后历史事件不会重放，靠各节点本地库兜底。
