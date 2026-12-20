# 契约 3：团队工具（原生 DSH 工具）

> 取代旧的 `03-mcp.md`。**团队工具不再是 MCP server**。
>
> 为什么改：MCP server 一旦在 profile 里注册就是**全局**的，所有会话都会多出
> 十一个工具，不管它跟当前任务有没有关系。那是"别的会话也很乱"的根因。
> 原生工具可以注册到 `agent.ctx` 作用域上，只对该会话可见。

## 1. 载体

| 项 | 值 |
| --- | --- |
| 定义位置 | `plugin/lib/tools.js` |
| 注册方式 | `agent.ctx.tools.register(definition)`（DSH 作用域注册） |
| 生命周期 | 会话被判定为团队会话时注册；开关关闭 / 会话结束 / 工作区切换时 `dispose()` |
| 底层 | 纯 HTTP 薄转发到 teamd，**不含业务逻辑** |
| 模型可见名 | `team_status` 等，无 `mcp__` 前缀 |

`plugin/index.js` 判定"这个会话要不要带工具"的唯一依据是会话 `cwd` 向上找到的
`.team/enabled` + `.team/project.json`（见 `plugin/lib/binding.js`）。
**绝不允许**用全局注册、全局 MCP、或"所有会话都注册然后靠模型自觉"。

## 2. 工具清单

| 工具 | 入参 | 行为 | 背后接口 |
| --- | --- | --- | --- |
| `team_status` | 无 | 项目名、基线、未提交数、待审批/待我审批、未读、同步、算力 | `GET /api/status` |
| `team_list_changes` | 无 | 变更列表（`path`、`status`、`add`、`del`） | `GET /api/projects/:pid/workstate` |
| `team_submit` | `message`(必填)、`paths?`、`reviewers?` | 提交；冲突返回冲突详情，不静默覆盖 | `POST /api/projects/:pid/submit` |
| `team_pull` | 无 | 拉远端；安全同步工作副本：补齐新文件、更新本地未修改的旧文件、删除本地未修改的旧文件；**本地修改/本地删除永不覆盖** | `POST /api/projects/:pid/pull` |
| `team_inbox` | 无 | 结构化未读摘要（模板拼装，非模型总结）；含 `compute.{pending,requests}` 待处理算力征集 | `GET /api/inbox` |
| `team_ledger_append` | `kind`、`body`、`refs`(必填) | 追加台账结论，`refs` 必须 `snap:/file:/run:/task:` | `POST /api/projects/:pid/ledger` |
| `team_remind` | `submissionId` | 提醒审批人，不会自动通过 | `POST /api/submissions/:id/remind` |
| `team_compute_request` | `cpu`、`memoryMb`、`purpose`、`to?` | 发起算力征集（广播或定向） | `POST /api/agent` action `compute_request` |
| `team_compute_decide` | `requestId`、`accept`、`minutes?` | 处理队友的算力征集；`accept=true` 必须给时长；**执行前必须得到主人明确同意** | `POST /api/agent` action `compute_decide` |
| `team_conflict_preview` | `conflictId` | 查看冲突双方内容 | `POST /api/agent` action `conflict_preview` |
| `team_conflict_resolve` | `conflictId`、`action` | 标记冲突已裁决 | `POST /api/agent` action `conflict_resolve` |

## 3. 返回值约定

DSH 的 `ToolDefinition` 要求声明 `output`：

```js
output: {
  schema: {},                                  // 注解型空 schema = 任意 JSON
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}
```

- 成功：`execute()` 返回 canonical JSON 值，`render` 转成文本块。
- 失败：`execute()` 抛 `Error`，注册表统一转成 `isError` 结果，模型看得到中文原因。
  例：「本机这个工作区还没有绑定项目：打开左侧「团队」面板 → 工作台，先建项目或粘贴邀请包加入。」
- 未绑定项目时，除 `team_status` 外全部工具报该错误——这是**正常态**，不是异常。

## 4. 参数校验

能在本地判定的参数错误**不发请求**（例如 `team_submit` 的空 `message`）。
这条有单测守着（`tests/unit/plugin-workspace.test.ts`）。

## 5. 设计约束

1. 工具名与含义固定，新增工具必须先在 `docs/change-requests/` 记一笔。
2. 不在工具层做 LLM 调用、不做摘要生成：未读摘要由 `core/submit.ts` 的 `inbox()` 模板产出。
3. 不在工具层做重试：网络抖动由 teamd 的 sync 客户端负责。
4. `team_submit` 冲突时的返回值直接透传 HTTP 409 的 body，调用方能拿到 `conflictId` 与逐文件冲突。
5. **平台侧 LLM 调用 = 0**：工具只是转发，判断全在 teamd。

## 6. 面板接口（同一契约文件，新的第二个暴露面）

浏览器侧 `plugin/client.js` 只依赖两条 Host 路由（`plugin/lib/routes.js`）：

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/team-platform/api/state` | 面板状态：teamd 是否运行、当前工作区、所有工作区的开关/绑定 |
| POST | `/team-platform/api/toggle` | `{ path, enabled }` 开关某个工作区（打开会拉起 teamd） |

改其中一边必须同步另一边——这是**唯一**让两边耦合的地方，不要扩散。
