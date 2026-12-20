# team-platform

面向 3–5 人竞赛团队的 AI 协作平台：**文件交流（主干快照 + 冲突可见）+ 可选算力调配（租约制）**，把「谁改了哪个文件、以什么版本、为什么这样改」变成可追溯的数据。

零 npm 依赖，Node 直接跑 `.ts`（22.18+，类型擦除）。平台侧 LLM 调用 = 0：身份卡、未读摘要、台账抽取全部是模板与规则。

代码结构导航见 [`docs/代码地图.md`](docs/代码地图.md)。

## 快速开始

```powershell
node --version                 # 需要 >= 22.18
npm run start                  # 起本机 teamd，默认 http://127.0.0.1:7788
npm run hub                    # 起中转 Hub，默认 7301（仅旧项目兼容/测试用；新队伍用 Gitee 团队仓库）
npm test                       # 全量测试
```

或者直接跑 `start-all.cmd`（起 hub + teamd）。

首次启动会在 `<dataDir>/work/.team/` 建库与对象库；`dataDir` 默认在用户目录下的 `~/.team-platform/`。

## 三分钟走一遍

1. `npm run start`，浏览器开 `http://127.0.0.1:7788` 就是工作台（建队伍、粘贴邀请包、看变更、提交、审批）。
2. 主节点在欢迎页「发起组队」：填项目名 + Gitee 私有仓库地址 + `projects` 私人令牌 → 直接得到最终邀请包 → 队友粘贴邀请包加入（不用注册 Gitee）。
3. 队友改文件 → `POST /api/projects/:pid/submit`：能自动合的直接进主干，冲突返回 409 并生成冲突记录，主干保留先到版本。
4. 审批人（提交时指定的人）在工作台 approve / reject；冲突由目录负责人裁决（没有负责人默认队长）；裁决前会先把暂存清单里缺的文件拉齐，拉不到就拒绝写主干（`BLOB_MISSING`）。


## 作为 DSH 插件安装

本仓库包含一个 DSH 插件包：`plugin/`（包名 `dsh-plugin-team-platform`）。它把「团队」面板挂到 DSH 侧边栏，按工作区自动拉起 teamd，并给该工作区的会话注入身份卡与 `team_*` 原生工具。

插件包是**自包含**的：打包时会把 teamd 运行时（`apps/` + `packages/`）一起塞进 `plugin/runtime/`，所以别人只需要这一个 tgz，不需要 clone 本仓库。

**DSH 应用内「添加插件」**是**输入式安装器**（不是商店，不能搜索）：接受「npm 包名 / GitHub 仓库地址 / 本地目录（或本地 `.tgz`）路径」。GitHub 地址与 `.tgz` 直链**不经过「安装源」**，需要本机直接能访问 GitHub；访问不了就用本地包。

### 方式一：DSH 插件界面填 GitHub 地址（对方能访问 GitHub）

本插件单独发布在公开仓库 [dsh-plugin-team-platform](https://github.com/Actor-Criticor/dsh-plugin-team-platform)，当前 `main` 就是 v0.4.5（发布提交 `15228c6`）。

1. 打开 DSH 的插件页 → 点「添加插件」。
2. 输入：`https://github.com/Actor-Criticor/dsh-plugin-team-platform`
3. 点安装，完成后**重启 DSH**。左侧会出现「团队」图标。

> 想锁死版本可填带 commit 的写法（界面支持 GitHub 地址规格）：`github:Actor-Criticor/dsh-plugin-team-platform#15228c670023a80544dd56036c8a3dc7fad2b1bb`；若界面不接受就填普通地址。
> 此方式与「安装源」无关，对方机器要能连 `github.com`，且 **pnpm 解析 git 依赖需要本机装有 `git`**；没有 git 或连不上 GitHub 时用下面的 tgz 直链。

### 方式一 B：DSH 插件界面填 tgz 直链（不用装 git）

在 DSH 插件页「添加插件」直接填这个地址（已实测可下载，约 204KB）：

```
https://cdn.jsdelivr.net/gh/Actor-Criticor/dsh-plugin-team-platform@15228c670023a80544dd56036c8a3dc7fad2b1bb/dsh-plugin-team-platform-0.4.5.tgz
```

点安装 → 重启 DSH。这条**只走 HTTPS 下载，不需要 git**，但本机仍要有 pnpm；如果 `cdn.jsdelivr.net` 连不上（远程主机强迫关闭连接），把域名换成下面任意一个（同一个文件）：

- `https://fastly.jsdelivr.net/gh/Actor-Criticor/dsh-plugin-team-platform@15228c670023a80544dd56036c8a3dc7fad2b1bb/dsh-plugin-team-platform-0.4.5.tgz`
- `https://gcore.jsdelivr.net/gh/...`（路径同上）
- `https://testingcf.jsdelivr.net/gh/...`（路径同上）
- `https://jsd.onmicrosoft.cn/gh/...`（路径同上）

> 注意区分：填 GitHub 仓库地址时 pnpm 当它是 git 依赖，会调用 `git ls-remote`；填以 `.tgz` 结尾的直链时 pnpm 只下载压缩包，不调用 git。

### 方式二：发本地包（GitHub 慢或不通时最稳）

把 `dist/dsh-plugin-team-platform-0.4.5.zip` 发给对方（或 `dist/dsh-plugin-team-platform-0.4.5.tgz`）：

- **zip**：对方解压 → DSH 插件页「添加插件」→ 填**解压目录的绝对路径**（目录里要有 `package.json`）→ 安装 → 重启 DSH。
- **tgz**：解压后填 `package` 目录的绝对路径；或直接把 tgz 的绝对路径填进「添加插件」输入框。
- 不习惯用界面时，命令行安装：

```bash
# Windows（路径换成实际位置）
dsh plugin --profile web add file:D:\path\to\dsh-plugin-team-platform-0.4.5.tgz

# macOS / Linux
dsh plugin --profile web add file:/path/to/dsh-plugin-team-platform-0.4.5.tgz
```

然后**重启 DSH**，左侧会出现「团队」图标。点开 → 选择/打开工作区 → 打开二级开关即可（首次会让你发起组队或粘贴邀请包）。

> **已装过旧版（0.3.x / 0.4.0 / 0.4.1 / 0.4.2 / 0.4.3 / 0.4.4）**：DSH 不会自动升级。**所有成员统一升级到 0.4.5**：0.4.0 有「0 字节文件导致团队仓库上传卡住、队友收不到审批」；0.4.1/0.4.2 还有事件倒序、SSE 不触发、审批后假删除、更新仓库不更新已有文件、红点漏亮等问题（详见 `docs/change-requests/CR-007-sync-audit-0.4.2.md`）；0.4.2 及之前恢复旧会话时 AI 拿不到身份卡和 `team_*` 工具（0.4.3 修复，见 `docs/change-requests/CR-008-resumed-session-injection-0.4.3.md`）；0.4.3 及之前算力征集不会进队友 AI 的收件箱/身份卡（0.4.4 修复，见 `docs/change-requests/CR-009-compute-ai-receive-0.4.4.md`）；0.4.4 及之前在线判定会被成员机器时钟偏差误判（0.4.5 修复，见 `docs/change-requests/CR-010-presence-clock-skew-0.4.5.md`）。建议先关闭 DSH（旧 teamd 进程会占用插件目录），再用命令行 `dsh plugin --profile web add github:Actor-Criticor/dsh-plugin-team-platform#15228c670023a80544dd56036c8a3dc7fad2b1bb` 或 `file:...\dsh-plugin-team-platform-0.4.5.tgz` 覆盖安装，然后重新打开 DSH；或在插件页卸载旧版后重装（若提示「文件被占用」，就改用命令行并先关 DSH）。
>
> **npm 包名**：目前**没有发布到 npm**（`dsh-plugin-team-platform` 在 npm 上 404），所以不能只填包名；包名安装要等以后发布。

对方的机器上需要：**DSH ≥ 0.2.0-rc.2（web profile）+ Node ≥ 24**。团队工具与工作台由插件自带的 runtime 跑，不需要额外安装 team-platform。

### 其他安装方式

```bash
# 从 npm 安装（发布后）
dsh plugin --profile web add dsh-plugin-team-platform

# 从本地目录安装（开发/调试用，需要在仓库内）
dsh plugin --profile web add file:/绝对路径/team-platform/plugin

# 从源码仓库安装（先 clone 仓库，再本地目录安装）
git clone https://github.com/Actor-Criticor/team-platform.git
dsh plugin --profile web add file:/path/to/team-platform/plugin
```

装完后确认 profile 的 `package.json` 里 `dsh.profile.bundles` 包含 `dsh-plugin-team-platform`。

> 只有 `web`（桌面 Web UI）profile 带客户端 UI；headless / sdk profile 只能用工具面，看不到工作台面板。

### 多人协作时要注意

- **每个人都要装插件**：工作台和各人的 teamd 都在各自电脑上跑，插件只负责把本机团队环境拉起来。
- **团队仓库（Gitee）**：发起组队时一次填好 Gitee 私有仓库地址 + 私人令牌；创建成功即开始团队仓库同步，返回的邀请包就是最终版。队友粘贴邀请包即可加入（不用注册 Gitee、不用再配置）。不再依赖任何人常开、不需要公网 IP/隧道。
- **仓库建好后锁定**：地址、分支、令牌都不可更改；工作台顶栏「团队仓库」只读显示。换仓库 = 重新发起队伍。完整步骤与排障见 [`docs/团队仓库.md`](docs/团队仓库.md)。
- **本地 Hub 仅兼容/测试**：0.4.0 之前创建的旧项目未迁移前仍可走本地 Hub；界面不提供 Hub 选项。旧项目在「团队仓库」里一次性绑定并重新发邀请包，成员导入新邀请包即可迁移。
- **邀请包**：建队成功弹窗、工作台顶栏「邀请」、DSH 侧边栏「邀请队友」都能复制（任何成员均可）；仓库文件夹名由项目 ID 派生，全员一致。
- **团队仓库容量**：Gitee 免费私有仓库单仓 500MB；本平台按内容去重上传所有历史版本，按"项目总量 ≤300MB"验收。接近上限前需多仓库/清理能力（尚未实现），不要直接换仓。

## 传到 GitHub

```bash
git init
git add .
git commit -m "team-platform v0.3.0"
git branch -M main
git remote add origin https://github.com/<你的账号>/team-platform.git
git push -u origin main
```

发布插件到 npm：`cd plugin && npm publish`（需要先 `npm login` 并确认包名可用）。

## 目录

```
packages/
  platform/   文件、进程、时钟、网络等系统能力（唯一允许碰 fs/os/child_process 的层）
  protocol/   类型、事件常量、契约接口、事件校验
  core/       事件日志后的 SQLite、CAS、清单、合并、工作副本、提交、分类、台账
  sync/       Lamport、事件日志、blob 同步、在场、Hub 客户端、团队仓库（cloud.ts / cloud-repo.ts）
  hub/        中转服务器（只转发与存储，不做业务裁决）
  compute/    算力：状态机、贪心匹配、租约、协商、执行器（可整目录删除）
apps/
  teamd/      本机守护进程
    main.ts         组装与生命周期（唯一入口）
    config.ts       本机配置、身份密钥、CLI 覆盖
    binding.ts      项目 ↔ 工作区绑定（.team/project.json）
    projector.ts    事件 → 本地状态回放
    invite.ts       邀请包编解码
    snapshot.ts     主干 → 工作副本落地
    tool-registry.ts HTTP 侧共用工具表
    http.ts         REST + SSE 路由
    static.ts       工作台静态资源
  web/        工作台静态页
plugin/       DSH 插件（独立包，零依赖）
  index.js         编排：会话归属判定 → 注入身份卡 + 注册原生工具；面板开关
  lib/binding.js   .team/enabled 与 .team/project.json 的判定
  lib/teamd.js     teamd 进程启停与接管
  lib/tools.js     十一个 team_* 原生工具（作用域注册，不是 MCP；含算力发起/决策）
  lib/card.js      身份卡构造与转义
  lib/routes.js    面板用的两条 Host 路由
  client.js        手写浏览器 bundle：左侧「团队」面板 + 工作台 iframe
tests/        unit / integration
docs/contracts/      四份契约：数据模型、协议、团队工具、DSH 挂点
docs/change-requests/ 接口变更记录
docs/代码地图.md      模块职责、数据流、改动指引、已知债务
```

## 关键约定

- **事件排序只认 `(lamport, origin)`**，`createdAt` 仅展示；同一节点 lamport 单调递增。
- **清单与文件块共用内容寻址对象库**，所以清单能像 blob 一样过 Hub；`snapshotId` 只由 `{parent, author, message, files}` 决定（幂等）。
- **冲突绝不静默覆盖**：冲突只发生在提交方本地时，队长也能裁决——`submit.requested` / `conflict.detected` 事件里内嵌清单，接收端据此补拉缺失 blob。
- **无本地改动才推进基线**：`pull` 先重扫，确认工作副本与主干一致才 `setBase`，避免把改动「洗」掉。
- **算力可整块摘除**：删掉 `packages/compute` 后核心功能照常，`/api/compute/*` 退化为 404（有集成测试守这条）。
- **只有 `packages/platform` 可以 import `fs`/`os`/`child_process`**，`core` 不 import `compute`，`protocol` 不反向依赖——边界测试守着。
- **插件注入必须注册在 `agent.ctx` 作用域**（DSH 的 `AssembleContext` 没有 agent 字段），详见 `docs/contracts/04-dsh-hooks.md`。
- **团队工具必须注册在 `agent.ctx.tools` 作用域**，只对"cwd 落在已启用工作区"的会话可见；**不要**退回全局 MCP，否则所有会话都会被污染。
- **项目归属跟着目录走**：项目身份存在 `<工作区>/.team/project.json`，全局 `config.json` 只留设备身份、端口、Hub。

## 工作区模型（二级开关）

一级开关 = 这个 bundle 在 DSH Plugins 页里是否启用。
二级开关 = `<工作区>/.team/enabled` 标记文件，由左侧「团队」面板控制。

打开二级开关后：
- 插件自动拉起 teamd（端口 7788），面板里直接是工作台；
- 该工作区（含子目录）下的**所有会话**自动带身份卡与 `team_*` 工具；
- 其他工作区的会话**完全干净**——没有工具、没有注入。

一期只支持同一时刻一个工作区启用；多工作区并发见代码地图债务 D-7。

## 文档

- `docs/代码地图.md`：模块职责、数据流、**改哪里该动哪个文件**、已知债务
- `docs/团队仓库.md`：团队仓库（Gitee 私有仓库）的发起组队、加入、锁定、旧项目迁移、排障、实测数据
- `docs/contracts/01-data-model.md`：SQLite 表、对象库布局、目录结构
- `docs/contracts/02-protocol.md`：事件类型、Hub 中转、teamd HTTP API、错误码
- `docs/contracts/03-tools.md`：团队工具（原生作用域注册）与面板接口
- `docs/contracts/04-dsh-hooks.md`：工作区判定、注入/采集契约、fail-open 规则、进程生命周期
- `docs/change-requests/CR-001-interface-supplements.md`：接口补充与原因
- `docs/change-requests/CR-002-workspace-model-and-native-tools.md`：工作区模型 + 工具改原生注册（废弃 MCP）
- `docs/change-requests/CR-003-teamd-hang-fix.md`：teamd 卡死修复（监听自激循环 + 状态接口重扫）

## 已知限制

- Windows 不支持挂起进程，`platform/process.ts` 的 `suspendProcess` 直接抛 `SUSPEND_UNSUPPORTED`（算力模块会据此降级）。
- 行级合并的 LCS 上限 4000 行，超过即退化为「整文件冲突」，交人裁决。
- 跨平台只在 Windows 上跑过自动化测试（Mac/中文文件名/超长路径/Word 占用属手工验证项）。
- `packages/core/store.ts`、`submit.ts` 与 `apps/teamd/http.ts` 仍是较大单文件，拆分计划见代码地图的「已知债务」。
