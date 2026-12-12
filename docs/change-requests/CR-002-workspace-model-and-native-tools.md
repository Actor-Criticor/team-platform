# CR-002：工作区 = 项目 + 工具改原生作用域注册（废弃 stdio MCP）

- 提出：用户反馈"插件里的开关、会话归属、工具污染"混乱
- 状态：已实现
- 影响：`plugin/**`（基本重写）、`apps/teamd/{main,config,binding}.ts`、`apps/team-mcp/`（删除）、
  `docs/contracts/{01,03,04}`、`架构.md` 第 4 节、DSH profile 的 `cordis.patch.yml`

## 1. 背景

旧实现有三个结构性问题，都不是"调一调参数"能解决的：

1. **工具是全局的**。团队工具走 `dsh-mcp-client` 在 profile 里注册 stdio MCP server，
   一旦注册，**所有会话**都会多出七个 `mcp__team__*` 工具——包括跟这个项目毫无关系的会话。
2. **没有会话归属概念**。身份卡按 agent 注入，但没有任何东西判断"这个会话属不属于本项目"，
   于是用户只能专门开一个"平台会话"去加项目、发消息，然后困惑"干活的会话怎么和它交流"。
3. **项目归属存在全局配置里**。`config.json` 的 `projectId` 是设备级的，一台机器只能记住一个项目，
   跟"一个工作区一个项目"的现实对不上。

## 2. 变更内容

| 变更 | 具体做法 | 为什么不能省 |
| --- | --- | --- |
| **删除 `apps/team-mcp/`**，工具改原生 | `plugin/lib/tools.js` 定义，`agent.ctx.tools.register()` 作用域注册 | `ToolRuntime.register` 是作用域感知的（scoped 遮蔽 global），只有它能做到"只对这个会话可见" |
| **会话归属 = 工作区** | 会话 `cwd` 向上找 `<dir>/.team/enabled` + `<dir>/.team/project.json` | 复用 DSH"会话归到其运行目录所属工作区"的原生语义，不另造绑定表；向上找还覆盖子目录与会话 |
| **二级开关落成标记文件** | `.team/enabled` 由插件读写；`.team/project.json` 由 teamd 读写 | 两个文件两个写者，永远不用读改写对方；状态跟着目录走，换机器/同步都带得过去 |
| **项目绑定跟着目录** | 新增 `apps/teamd/binding.ts`；启动时绑定优先于 `config.projectId` | 一台机器可以有多个项目，各自在自己的目录里 |
| **左侧「团队」面板** | `sidebar.panellist` + `main` 键控槽位；`/team-platform/api/{state,toggle}` 两条 Host 路由 | 开关 + 工作台收进 DSH，不再需要单独的浏览器窗口和命令行 |
| **teamd 自动启停** | `plugin/lib/teamd.js` 拉起/接管/停止子进程 | "打开开关就自动开启平台"；优先接管 `start-all.cmd` 手动起的实例 |
| **删掉 profile 里的 `mcp-team-platform` 行** | 手工删除（已做） | 不删的话所有会话仍然会被污染，前面的改动全部白做 |

## 3. 兼容性

- **旧项目数据不受影响**：老项目的库在 `~/.team-platform/work/.team/`，仍在原处；
  新模型下它对应"一个没有登记为工作区的目录"，不会被自动接入。要迁到新模型只需把那个目录
  作为一个 DSH 工作区加进来，再打开开关。
- **`config.json` 里的 `projectId` 保留**作为回退路径：没有绑定文件时仍按它启动（旧行为）。
  首次在有 `projectId` 的目录上启动时，会自动补写 `.team/project.json` 完成迁移。
- **工具名不变**（`team_status` 等七个），模型侧行为一致；只是从 `mcp__team__*` 变成原生名。
- **`plugin/manifest.json` 删除**：它是早期自拟的清单格式，DSH 实际读的是 `package.json`
  的 `dsh.bundle` / `dsh.client`，那份文件从来没有被消费过。

## 4. 验收

```powershell
npm test    # 251 个用例全绿
```

新增/重写的测试：

| 文件 | 守什么 |
| --- | --- |
| `tests/unit/plugin-workspace.test.ts` | 绑定判定、向上查找、转义、工具定义形状、参数本地校验 |
| `tests/unit/plugin-inject.test.ts` | **不该接入时绝不接入**（普通目录 / 开关没开 / teamd 没起） |
| `tests/unit/plugin-client.test.ts` | 浏览器 bundle 的 loader id、`sidebar.panellist` 与 `main` 的 id/key 对齐 |
| `tests/integration/workspace-binding.test.ts` | 绑定落盘、重启恢复、多工作区不串味、悬空绑定不崩 |
| `tests/integration/plugin-supervisor.test.ts` | spawn → 健康 → 建项目 → 接管 → 停止；端口冲突可读报错 |
| `tests/integration/plugin-e2e.test.ts` | 真 teamd + 假宿主：该接入时注入卡片 + 注册齐七个工具；别的目录完全干净；卸载清理 |

手工验收（必须做，自动化覆盖不到浏览器侧）：

1. 重启 DSH → 左侧出现「团队」图标；
2. 添加一个工作区 → 面板里打开开关 → 出现工作台；
3. 该工作区下新开会话 → 有 `<team-context>` 与 `team_*` 工具；
4. **另一个工作区的新会话 → 没有任何团队工具**（本次重构的核心验收点）。
