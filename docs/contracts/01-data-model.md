# 契约 1：数据模型（SQLite + 内容寻址对象库）

所有表都由 `packages/core/migrations.ts` 一次建齐，`schema_version` 记在 `meta` 表里。
时间统一存毫秒整数；事件顺序只看 `(lamport, origin)`，`createdAt` 只用于展示。

## 1. 表

| 表 | 主键 | 作用 | 关键列 |
| --- | --- | --- | --- |
| `identity` | `nodeId` | 本机身份（首次启动生成） | `nodeId` `memberId` `publicKey` `privateKey` `createdAt` |
| `projects` | `projectId` | 项目与设置 | `name` `leaderId` `inviteSecret` `hubUrls` `settings`(JSON) |
| `members` | `(projectId, memberId)` | 成员名单 | `displayName` `role` `deviceName` `status` `joinedAt` `leftAt` |
| `events` | `eventId` | 事件日志（只追加） | `(projectId, lamport, origin)` 索引、`type` `actor` `payload` `refs` `prevHash` |
| `snapshots` | `(projectId, snapshotId)` | 主干快照清单 | `seq` `parent` `author` `message` `createdAt` |
| `snapshot_files` | `(projectId, snapshotId, path)` | 清单展开，便于按路径查 | `hash` `size` `mode` |
| `workstate` | `(projectId, path)` | 工作副本扫描结果 | `hash` `baseHash` `status` `changedAt` |
| `submissions` | `submissionId` | 提交单 | `status` `reviewers` `staged`(JSON 清单) `baseSnapshotId` `snapshotId` |
| `conflicts` | `conflictId` | 冲突现场 | `paths`(JSON `MergeConflict[]`) `status` `resolution` `stewardId` |
| `ledger` | `entryId` | 台账结论 | `kind` `body` `refs` `author` `supersedes` |
| `runs` | `runId` | 运行记录（引用 `run:` 的来源） | `kind` `status` `startedAt` `endedAt` `metrics` |
| `sync_cursor` | `(projectId, origin)` | 已消费到的 lamport | `lamport` |
| `presence` | `(projectId, memberId)` | 在场软状态 | `state` `connection` `lastSeen` |
| `outbox` | `eventId` | 待推送事件队列 | `sentAt` |
| `meta` | `key` | 迁移版本等杂项 | `value` |

约束：

1. `events.eventId` 幂等——同 id 二次写入被忽略，不抛错（跨机回放、重复投递都靠它）。
2. `workstate.status ∈ {added, modified, deleted}`；`hash` 为 `null` 表示文件已不存在。
3. `submissions.staged` 是「批准后要落地的目标清单」，批准前必须重新做三方校验；文件内容本身不进库，进对象库。
4. `conflicts.paths` 里每一项都是 `{path, base, head, mine}` 四元组（`FileEntry | null`）。

## 2. 内容寻址对象库（`packages/core/cas.ts`）

```
<workspaceDir>/.team/objects/ab/cd/<sha256>   # 文件块与清单共用同一对象库
<workspaceDir>/.team/tmp/                     # 写入中转，原子 rename
```

- 清单不再单独存 `manifests/`：`putManifest(manifest)` = `put(canonicalManifestJson)`，所以**清单 hash 就是对象 hash**，可以像普通 blob 一样跨机传输。
- `cas.has(hash)` 对清单和文件块一律有效；同步侧据此判断「还缺哪些 blob」。
- `snapshotId` 只由 `{parent, author, message, files}` 决定，不含 `createdAt`——同内容重复提交得到同一个 id（幂等）。

## 3. 目录布局

```
<dataDir>/config.json                     # 设备级配置（端口、hubUrl、节点 id、成员 id）
<dataDir>/logs/teamd-YYYY-MM-DD.log       # 日志，按天切
<dataDir>/work/                           # 默认 workspaceDir（不传 --workspace 时用）
<workspaceDir>/.team/project.json         # 项目 ↔ 工作区绑定（项目身份跟着目录走）
<workspaceDir>/.team/enabled              # 二级开关标记（插件写，空文件）
<workspaceDir>/.team/team.db              # SQLite
<workspaceDir>/.team/objects/             # 对象库
<workspaceDir>/.team/tmp/                 # 原子写中转
```

- `.team/` 必须由 `ensureDirs` 提前创建，否则新 dataDir 上 `openStore` 直接报 `unable to open database file`。
- **`project.json` 是项目归属的唯一真相**：`teamd` 启动时优先读它，其次才回退到 `config.json` 里的 `projectId`（旧版遗留）。创建/加入项目时会写入它。
- **`enabled` 是插件独占写的标记**，teamd 不读也不写。两个文件分开，是为了让"建项目"和"开平台"两件事永远不会互相覆盖。
- 项目目录存在 `.git` 时，插件打开开关会自动把 `.team/` 追加进 `.gitignore`（里面是本机数据库和对象库，绝不能提交）。

## 4. 变更记录

| 变更 | 原因 | 影响 |
| --- | --- | --- |
| 清单并入对象库，删除 `manifestsDir` | 原先 `cas.has(manifestHash)` 为 false，BlobSync 静默跳过清单，同步链路拿不到快照 | `stats()` 只返回 `{objects, bytes}` |
| `computeSnapshotId` 不再吃 `createdAt` | 同内容不同时刻会得到不同 id，破坏幂等 | 重算所有历史快照 id |
| `listLedger` 改为 `createdAt DESC` | 台账以「最新结论优先」展示，界面与 CLI 都按此读 | 依赖顺序的调用方需自行 reverse |
