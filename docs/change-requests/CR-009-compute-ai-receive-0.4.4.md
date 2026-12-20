# CR-009：算力征集让队友的 AI 也能接收（v0.4.4）

> 状态：**已实现，v0.4.4（2026-12-20）**。触发：用户问「向队友发起算力征集时，队友的 AI 如何接收？如果队友没有创建好窗口能接收吗」。

## 原来的行为（缺口）

- `team_compute_request` 只负责**发起**：A 的 AI 调它 → `compute.probe.sent` 事件 → 同步层送到 B 的 teamd；
- B 的工作台消息中心出现「算力征集」卡，**由 B 的人**点同意/拒绝/选时长；
- B 的 AI 侧：
  - 身份卡只写审批/冲突，不写算力征集；
  - `team_inbox` 只统计消息/审批/冲突，不含算力征集；
  - 没有 `compute_decide` 工具；
  - 新征集到达时不会给正在运行的会话任何通知。
- 所以 B 的 AI 完全不知道有征集；只有 B 的人看工作台卡片才能处理。A 的 AI 也无法从工具层确认 B 是否接受。

## 现在的行为（v0.4.4）

1. **`team_inbox` / `/api/inbox` 增加 `compute`**：`{ pending, requests }`，列出等我处理的算力征集（requestId、发起人、CPU/内存/用途）。
2. **`team_status` 增加** `inbox.compute` 与 `compute.requestsForMe` 计数。
3. **身份卡增加算力征集段**：新会话 / 恢复会话时，卡片会列出待处理征集，并提示「先问主人是否借出、借多久，再用 `team_compute_decide`」。
4. **新工具 `team_compute_decide`** 与 AI 固定动作 `compute_decide`：
   - `accept=true` 必须带 `minutes`（1–1440），`accept=false` 拒绝；
   - 工具描述明确要求**先让主人明确决定**，不能替主人自动同意；
   - 仍可在工作台消息中心由人点同意/拒绝。
5. **到达通知（仅活跃会话）**：插件每 4 秒看一次 `/api/center`；对新出现的、待我处理的算力征集，向**正在运行且属于当前团队工作区**的会话调用 `agent.inject()`，注入一段 `<team-context kind="compute-request">` 运行上下文。
   - **只 inject，不唤醒**：不会自动开一轮模型调用（平台侧 LLM 调用仍为 0，也不会偷偷消耗成员额度）。会话空闲时，主人下一次发消息/恢复会话，AI 就能看到；
   - 如果该请求已经由人在工作台处理，提示里也说明「可忽略，先查 team_inbox 确认仍 pending」。

## 「队友没开窗口能接收吗」

| 队友状态 | 能否收到 | 结果 |
|---|---|---|
| DSH 开着、团队开关开着、**有 team 会话在运行** | 是 | 8s 内 teamd 收到事件；工作台出现卡片；插件把通知 inject 到会话（下一条消息/下一个 step 可见）；B 的 AI 可问主人后用 `team_compute_decide` 处理 |
| DSH 开着、团队开关开着、**没有 team 会话** | 部分 | teamd 仍同步，消息中心有卡；**没有 AI 在运行**，AI 不会自动知道；等 B 创建/恢复一个 team 会话，身份卡与 `team_inbox` 里就有待处理征集 |
| DSH 没开或团队开关关着 | 否（实时） | B 的 teamd 不在；请求留在 Gitee；等 B 打开 DSH/团队开关后补拉，卡片出现；再开会话时 AI 能看到 |
| B 的人只想手动处理 | 是 | 不需要 AI 会话；只要 DSH/团队开关开着，工作台消息中心就能点同意/拒绝 |

**结论**：平台无法在队友没有 DSH 进程/会话时凭空运行他的 AI（也不允许平台侧调模型）；请求不会丢，会在 Gitee 排队，等 DSH/团队会话出现时送达。若希望 B 的 AI **自动**在后台回复，需要 B 保持一个 team 会话并允许自动唤醒；当前版本选择不自动唤醒（避免无人的模型调用/误借算力），AI 只在下一次交互时看到通知。

## 验证

- `tests/integration/compute-ai.test.ts`：A 通过 `/api/agent compute_request` 广播 → B 的 `/api/inbox.compute` 出现该请求且字段正确 → B 通过 `/api/agent compute_decide` 同意 → A 的 `myRequests` 变为 accepted → B 的 inbox 清空。
- `tests/unit/plugin-workspace.test.ts`：身份卡列出待处理算力征集并提示 `team_compute_decide`。
- `plugin-e2e`：工具数更新为 11（新增 `team_compute_decide`），`resume`/`compact` 仍断言齐全。
- 全量测试 **334** 项通过（新增 compute-ai 与身份卡算力征集用测试）。
- 说明：自动 inject 的真实 DSH 会话验证需要重启 DSH 后由成员实际发起；插件侧只调用公开的 `agent.inject()`，失败会写诊断日志，不阻塞；即使注入失败，身份卡与 `team_inbox` 仍能兜底。
