# CR-008：恢复的旧会话拿不到团队身份卡与工具（v0.4.3 修复）

> 状态：**已修复，v0.4.3（2026-12-20）**。触发：用户在项目工作区开会话测试「算力征集」，AI 完全不知道有团队平台，自己去 DSH 安装目录和本地文件里翻找 `team_*` 工具。

## 现场

- 会话：`session-0e148169-4376-45ec-83bd-1eda59f93212`，cwd `D:\Desktop\测试`。
- 会话 header 的 `createdAt` 是 **2026-12-19 00:35**，但用户消息时间是 **2026-12-20 21:46**：这是**恢复的旧会话**，不是新建会话。
- 会话的 `request/header` 里没有任何 `team_*` 工具；消息里没有 `<team-context>`；AI 只能自己去读 `.team`、进程和插件安装目录。
- 同时刻 teamd 正在服务 `D:\Desktop\测试`（`.team/enabled` 与 `project.json` 都在），工作台正常。

## 根因

`plugin/index.js` 的 `agent/created` 监听器有一条从 v0.3.0 就存在的逻辑：

```js
const SKIP_SOURCES = new Set(['resume', 'compact']);
...
if (SKIP_SOURCES.has(source)) return;
```

DSH 的 `agent/created` source 有 `startup` / `resume` / `clear` / `compact`。DSH 的 runtime context（身份卡）和工具 schema 都是**按 agent 注册**的；恢复旧会话/压缩后会创建新的 agent，必须重新安装。跳过 `resume`/`compact` 的后果：

- 旧会话在"团队开关还没开 / 插件还没装 / 还没加入项目"时创建 → 从未注入过；
- 以后恢复它，`source=resume`，插件直接 return → **永远拿不到身份卡和 `team_*` 工具**；
- 新建会话（`startup`）不受影响，但用户看到的"我新建了会话"实际是恢复 12/19 的空会话，于是表现为"新建会话也不知道平台"。

DSH 内置的 `dsh-file-reference-local` 等插件对所有 source 都重新安装，没有跳过 resume。

## 修复

1. 删除 `SKIP_SOURCES` 逻辑；`agent/created` 对所有来源都执行 `applyToAgent`（`startup` / `resume` / `clear` / `compact`）。身份卡的更新由 DSH runtime-context 机制处理；重复时只是多一段当前状态快照，不会再出现"完全缺失"。
2. 插件 `getState()` 增加 `sessions: [{ workspaceDir, applied }]` 诊断字段，可直接确认某个 agent 是否已经装上身份卡与工具。
3. 回归测试 `tests/integration/plugin-e2e.test.ts`：在 `startup` 之外，额外对 `resume`、`compact` 各创建一个 agent，断言身份卡注入且 10 个 `team_*` 工具齐全；agent 销毁后工具撤干净。

## 升级与验证

- 版本：`dsh-plugin-team-platform` **0.4.3**；需要重启 DSH 让 host 插件重新加载。
- 验证方式：
  1. 重启后查看 `GET /team-platform/api/state`，`sessions` 里对应工作区的 `applied` 应为 `true`；
  2. 打开旧的 `D:\Desktop\测试` 会话，发一句"列出团队状态/算力征集"，AI 应能直接看到 `<team-context>` 并使用 `team_*` 工具；
  3. 新建会话同样应带身份卡与工具。
- 说明：0.4.2 的 teamd/工作台/同步修复不受影响；0.4.3 只改插件会话注入。
