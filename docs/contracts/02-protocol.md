# 契约 2：协议（事件 + Hub 中转 + 本机 HTTP API）

## 1. 事件

```ts
type TeamEvent = {
  eventId: string;      // sha256(规范化 body)，天然去重
  projectId: string;
  lamport: number;
  origin: string;       // 产生事件的节点 id
  type: string;         // 见下表
  actor: { memberId: string; displayName: string; nodeId: string };
  payload: unknown;
  refs: string[];       // snap: / file: / run: / task:
  createdAt: number;    // 物理毫秒，只用于展示
  prevHash: string | null;
};
```

排序规则：**只按 `(lamport, origin)` 字典序**，`createdAt` 不参与。同一节点单调递增，远端事件 `observe()` 时抬高本地钟。
本地事件**不** observe —— 否则本地 lamport 会跳号（1、3、5）。

### 1.1 事件类型

| 类型 | payload 要点 |
| --- | --- |
| `member.joined` | `member` 全量（含 `publicKey`） |
| `member.left` / `member.removed` / `member.renamed` | `memberId`、`displayName` |
| `leader.transferred` | `from`、`to` |
| `dir.steward.set` | `path`、`memberId` |
| `project.settings.changed` | `settings` 全量 |
| `snapshot.created` | `snapshotId`、`parent`、`manifestHash`、`files` 计数、`author`、`message` |
| `submit.requested` | `submissionId`、`author`、`memberId`、`createdAt`、`staged`（清单全量）、`reviewers`、`baseSnapshotId` |
| `submit.accepted` / `submit.rejected` | `submissionId`、`snapshotId?`、`decidedBy`、`reason` |
| `conflict.detected` | `conflictId`、`submissionId`、`paths`、`stewardId`、`submission`（提交方上下文）、`mine`（提交方清单） |
| `conflict.resolved` | `conflictId`、`resolution ∈ {merged, rejectA, rejectB, reject}`、`snapshotId?` |
| `message.posted` | `text`、`threadId` |
| `ledger.appended` | `entryId`、`kind`、`body`、`refs`、`author`、`createdAt`、`supersedes` |
| `run.completed` | `runId`、`kind`、`status`、`metrics` |
| `compute.state.changed` / `compute.probe.sent` / `compute.lease.granted` / `compute.lease.revoked` / `compute.job.finished` | 算力模块自用，见 `packages/compute` |
| `presence.changed` | 软状态，**不写事件日志**，只走 Hub 内存广播 |

### 1.2 事件内嵌清单的原因

冲突只发生在提交方本地时，队长在另一台机器上看不到现场，也无法裁决。所以：

- `submit.requested` 带完整 `staged` 清单，`conflict.detected` 带 `submission` + `mine` 清单。
- 接收端 `manifestsInEvent(event, store, projectId)` 统一取出清单（`snapshot.created` 从库取，提交类事件从 payload 取），`pushSnapshotBlobs` 把**清单 JSON + 引用文件块**一起推到 Hub。
- 队长 approve / resolve 前调用 `ensureStagedContent`，把暂存清单缺的文件从 Hub 拉齐；拉不到就抛 `BLOB_MISSING`——**宁可不裁决，也不写出内容缺失的主干**。

## 2. Hub 中转（`packages/hub/server.ts`）

Hub 只做转发与存储，不理解业务：收到事件就落内存 + 可选的 `--data` 目录持久化，不做冲突裁决。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health`、`/relay/health` | `{ok, projectId?, events, blobs}` |
| POST | `/relay/events` | body `{events: TeamEvent[]}`；返回 `{accepted, acceptedIds, rejected, maxLamport}`。**发送方只标记 `acceptedIds`**，被校验拒绝的事件留在 outbox 并打 warn，避免静默丢事件 |
| GET | `/relay/events?projectId=&since=&limit=` | 拉增量；`since` 语义是 **`lamport > since`**，同 lamport 不同 origin 用游标 `since-1` 容忍重复 |
| GET | `/relay/stream?projectId=&since=` | SSE，实时推事件（`data: <event json>`） |
| GET | `/relay/blobs?hashes=a,b,c` | 查缺，返回 `{have: [...], missing: [...]}` |
| GET | `/relay/blob/<hash>` | 取 blob（清单与文件块同源） |
| POST | `/relay/presence` | 上报在场 `{projectId, memberId, state, connection}` |
| GET | `/relay/presence?projectId=` | 拉在场列表，`lastSeen` 超过 15s 判离线 |

`stop()` 必须主动断开 SSE 与 keep-alive 连接（`closeIdleConnections` / `closeAllConnections` + 2s 兜底），否则关不干净、集成测试会挂到超时。

## 3. 本机 teamd HTTP API（`apps/teamd/http.ts`）

默认 `http://127.0.0.1:7788`。所有响应都是 `{ok: boolean, ...}`，错误另带 `error`（机器可读码）与 `message`（中文说明）。

### 3.1 基础

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | **轻量探活**：`{ok, nodeId, memberId, displayName, agentId, workspaceDir, projectId, projectName, baselineSnapshotId, uptimeMs, compute}`。不扫盘、不算变更，面板/工具/外部探活都用它 |
| GET | `/api/status` | 给工作台看的一屏数据。注意：`changes` **最多 200 条**，总数看 `changesTotal` |
| GET | `/api/stream` | SSE，本机事件广播（界面刷新用） |
| GET/POST | `/api/projects` | 列表 / 新建（`{name}`，新建后自动成为队长并建基线空快照） |
| POST | `/api/join` | `{invite, displayName?, deviceName?, preview?}`；`preview:true` 只校验邀请不落库 |

### 3.2 项目内（`/api/projects/:pid/...`，`pid` 必须是本机当前项目）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `invite` | 生成邀请包 |
| GET | `workstate?limit=` | `{baseline, changes[], count, total, truncated, scannedAt}`；默认最多 200 条，`limit` 可调 |
| GET | `diff?path=` | 单文件 unified diff 预览 |
| POST | `submit` | `{paths?, message, reviewers?}`；`200 accepted/pending`，**冲突返回 409** |
| POST | `pull` | 拉远端 + materialize + **重扫后**在「无本地改动」时推进基线，返回 `{updated, materialized, base}` |
| GET | `submissions?status=&forMe=1` | 提交列表 |
| GET | `conflicts?status=open\|resolved\|all` | 冲突列表 |
| GET | `members` | 成员 + 在线状态（15s 心跳窗口） |
| GET/POST | `ledger` | 台账列表（最新在前）/ 追加（`kind`、`body`、`refs`、`supersedes?`） |

### 3.3 提交与冲突操作

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/submissions/:id/approve` | 批准；落地前 `ensureStagedContent` + 重新三方校验 |
| POST | `/api/submissions/:id/reject` | 驳回（`{reason}`） |
| POST | `/api/submissions/:id/remind` | **接口补充（4.5 未列）**：只发提醒事件，不会自动通过 |
| POST | `/api/conflicts/:id/resolve` | `{resolution} ∈ {merged, rejectA, rejectB, reject}`；`merged` 时落地暂存清单 |

### 3.4 未读与算力

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/inbox` | 结构化未读摘要（模板拼装，不是模型总结） |
| GET | `/api/compute/status` | 算力关闭时 **404**，`error: 未启用` |
| POST | `/api/compute/state` | 切换算力姿态（`present` / `away` / `busy` 等） |

### 3.5 错误码

`BAD_NAME`、`BAD_INVITE`、`BAD_PATH`、`NO_PROJECT`、`NOT_FOUND`、`FORBIDDEN`、`BLOB_MISSING`、`COMPUTE_OFF`。
`BLOB_MISSING` 表示「内容没拉齐，拒绝写入主干」，属于保护性失败，不是 bug。

## 4. 提交语义

`submit` 的三种结果：

```ts
{ ok: true,  status: 'accepted', submissionId, snapshotId, summary, autoMerged[] }
{ ok: true,  status: 'pending',  submissionId, reviewers[], summary }      // 命中审批目录
{ ok: false, status: 'conflict', submissionId, conflictId, conflicts[], stewardId, message }
```

- 自动合并走 `packages/core/merge.ts` 的五分支判定（双方都改 → 行级 LCS，超过 4000 行退化为冲突）。
- 冲突绝不静默覆盖：主干保留先到版本，提交方拿到 `conflict.detected` 事件与本地冲突记录。
