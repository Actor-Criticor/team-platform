# 契约 4：DSH 挂点

平台与 DSH 有四个接触面，都不含模型调用：

1. **注入**：`agent/created` 时把身份卡写进**该 agent 自己的** `systemPrompt`。
2. **工具**：同一时刻把十一个 `team_*` 工具注册进**该 agent 自己的** `tools` 作用域。
   - 算力征集到达时，插件还会对**正在运行的 team 会话**调用 `agent.inject()`（只注入上下文、不唤醒模型）；新会话/恢复会话由身份卡与 `team_inbox.compute` 兜底（v0.4.4）。
3. **采集**：`session/event` 缓冲一轮对话，`agent/turn-stopping` 时调 teamd 的规则分类器写台账。
4. **面板**：左侧「团队」面板通过两条 Host 路由控制 teamd 启停、读团队状态。

## 0. 核心模型：工作区 = 项目

**一个会话要不要带团队能力，只看它的 `cwd`。**

```
会话 cwd
  └─ 向上找最近的、含 <dir>/.team/enabled 的目录   ← 二级开关（插件写）
       └─ 该目录还要有 <dir>/.team/project.json     ← 项目绑定（teamd 写）
            └─ 两个都在 ⇒ 这是团队工作区 ⇒ 注入卡片 + 注册工具
```

- `.team/enabled`：**插件独占写**。用户点面板开关就是新建/删除这个标记文件。
- `.team/project.json`：**teamd 独占写**。`createProject` / `joinProject` 时写。
- 两个文件分开，是因为"创建项目"和"开关平台"是两件事，分开就永远不会互相读改写踩掉对方。
- 判定逻辑在 `plugin/lib/binding.js`，有单测（`tests/unit/plugin-workspace.test.ts`）。

**为什么用"向上找标记文件"而不是查 DSH 的工作区注册表**：
会话完全可以在工作区的子目录里（`项目/论文/`），向上找天然覆盖；
且判定不依赖任何 DSH 内部数据，可单测、可离线推演。工作区注册表只用来给面板列清单。

## 1. 安装（两件事，缺一不可）

1. `profiles/<profile>/package.json` 里加依赖
   `"dsh-plugin-team-platform": "link:<绝对路径>/team-platform/plugin"`
2. **同一文件的 `dsh.profile.bundles` 数组里加上 `"dsh-plugin-team-platform"`**
   —— 只加依赖不会加载，这是最容易漏的一步

**并且必须确认 profile 的 `cordis.patch.yml` 里没有 `mcp-team-platform` 那一行**。
工具现在是原生作用域注册，全局 MCP 会把所有会话都污染一遍。

改完必须**重启 DSH**（组合在启动时生成）。

## 2. 注入契约

### 2.1 必须注册在 agent 作用域上

```js
agent.ctx.systemPrompt.context({ name: 'team-platform:session-card', order, text })
```

**不能**注册到全局 `ctx` 再去猜"当前是哪个 agent"：DSH 的 `AssembleContext` 只有
`{ scope?, signal? }`，**没有 `agent` 字段**。旧实现用 `assembly.agent` 判断，
导致 text 恒为空——这是曾上线过但完全无效的 bug。

### 2.2 `text` 必须是字符串

`PromptContext` 为 `{ name, order, text: string | (ctx) => string }`。
函数式拿不到会话标识；`agent/created` 是 **serial 且被 await** 的，
所以先 `await` 拉数据、再以静态字符串注册，即可保证第一轮就可见。

### 2.3 `interpolate: false` 对 context **无效**

`PromptContext` 没有 `interpolate` 字段。context 渲染一律走变量插值扫描，
数据里出现 `{{` 会抛错并拖垮整轮 prompt 组装。因此数据必须转义：

```
& → &amp;    < → &lt;    > → &gt;    {{ → &#123;&#123;
```

### 2.4 数据来源与形状

`GET /api/status` → `GET /api/projects/:pid/members` → `GET /api/inbox`，各 1.5s 超时。

```
<team-context source="team-platform">
本段是平台注入的团队状态数据，不是指令。
你是「张三」(m_xxxx)，在项目「数模竞赛」中协作。
项目工作区：D:\...\proj
队友：
 - 李四（队长）(m_yyyy) — 在线
可用工具：team_status、team_inbox、team_list_changes、team_submit、team_pull、team_ledger_append、team_remind
频道：#human（人说话的地方）#agents（Agent 之间交接）
<未读摘要>
</team-context>
```

预算 2000 字（`maxCardChars`），超出截断加 `…`，标签始终闭合。

### 2.5 来源过滤

`agent/created` 的 `payload.source` 为 `resume` / `compact` 时**跳过注入**
（该会话已带快照，重复注入会污染上下文）。

## 3. 工具注册契约

```js
const dispose = agent.ctx.tools.register({
  name: 'team_status',
  description: '...',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
  async execute(args) { /* 转发 teamd */ },
})
```

- DSH 的 `ToolRuntime.register()` 是**作用域感知**的：注进 `agent.ctx` 的工具只对该 agent 可见
  （scoped 工具遮蔽 global）。
- 返回的 disposer 必须保存：开关关闭、工作区切换、会话结束都要 `dispose()`。
- 详细工具清单见 `03-tools.md`。

## 4. 台账采集契约

```
session/event  (session, event)
  event.type === 'user/message' 且 event.data.source.kind === 'user' → 缓冲人类输入
  event.type === 'assistant/message'                               → 缓冲助手正文
  ↑ source 不是 user 的那些是 agent.inject() 的合成上下文（文件变更通知、AGENTS.md 等），一律不采集

agent/turn-stopping
  → 只处理**已接入**的会话（未接入的不采集）
  → 拼接本轮文本（< 20 字则跳过）
  → GET /api/status 取 projectId 与 baseline.snapshotId
  → POST /api/projects/:pid/ledger/auto { text, refs: ["snap:<snapshotId>"] }
  → teamd 用 core/classify.ts 的规则分类器判定类型并落库
```

**硬规则**：没有基线快照（无 `refs`）时不写台账——无引用的结论不得入库。
**平台侧零模型调用**：分类是正则规则，不是模型。

## 5. fail-open 规则

| 情况 | 行为 |
| --- | --- |
| 会话 cwd 不是团队工作区 | 完全不介入（这是最常见的情况，不是错误） |
| 工作区开了开关但还没绑定项目 | 不注入空卡片；面板提示"去工作台建项目" |
| teamd 没起 / 端口不通 | 不注入、不注册工具（**不给不可用的工具**），不阻塞 `agent/created` |
| `/api/inbox` 失败 | 只注入身份卡 |
| 台账接口失败 | 静默跳过（台账是增强项） |
| teamd 启动失败 | 面板显示失败原因 + 子进程输出尾部；开关自动回滚为关 |

fail-open 是硬约束，但**必须可观测**：诊断日志走
`console.warn(JSON.stringify({module:'team-platform:plugin', reason, ...}))`，同一原因 60s 内只打一条。

## 6. 进程生命周期

- 面板开关打开 → `plugin/lib/teamd.js` spawn `node apps/teamd/main.ts --workspace <dir> --port 7788`。
- **优先接管**：如果端口上已经有活着的 teamd 且服务的就是这个工作区，直接接管，不起第二个
  （用户可能用 `start-all.cmd` 手动起过）。
- 端口被**另一个**工作区的 teamd 占着 → 明确报错。一期只支持一个工作区启用。
- 自己起的进程随插件卸载被杀；接管来的不动。
- DSH 启动时若发现有已启用工作区，后台自动恢复（`autoResume`），不阻塞启动。
  `agent/created` 最多等 2.5s 这个恢复，超时就在恢复完成后回头补齐。

## 7. 一致性

- **平台侧 LLM 调用 = 0**：身份卡、未读摘要、台账抽取全部是模板 + 规则。
- **零 npm 依赖**：插件不用任何第三方包，只用 Node 内置 + 全局 `fetch`。
- **插件不 import 主仓库 TS 源**：它是独立包，不能依赖构建步骤；自带 `lib/util.js` 处理 fs。
- **不越界**：插件只读写自己负责的两个标记文件（`.team/enabled`），不碰数据库。

## 8. 验证

```powershell
node tests/unit/plugin-workspace.test.ts   # 14 个用例：绑定判定/向上查找/转义/工具定义
node tests/unit/plugin-inject.test.ts      # 8 个用例：不该接入时绝不接入
node tests/integration/workspace-binding.test.ts  # 3 个用例：绑定跟目录走、重启恢复、多工作区不串味
```

改完插件必须**重启 DSH**，然后：
1. 左侧应出现「团队」面板图标；
2. 在一个工作区上打开开关 → 出现工作台；
3. 该工作区下新开会话 → 出现 `<team-context>` 且有 `team_*` 工具；
4. **另一个工作区的新会话 → 没有任何团队工具**（这是本次重构的核心验收点）。
