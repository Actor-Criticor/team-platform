# CR-010：在线状态误判（成员机器时钟偏差）v0.4.5

> 状态：**已修复，v0.4.5（2026-12-20）**。触发：队友在 B 机连续观察，A 的 `presence.lastSeen` 每 20 秒前进一次、状态 `present/connected`，但 B 侧始终滞后约 2 分钟，`/api/center` 与 `team_status` 一直把 A 显示为 `disconnected / online:false`。

## 这不是云端同步延迟

- B 看到的 A `lastSeen` **每 20 秒向前推进**，说明 A 心跳已正常同步到 B；如果是同步延迟，滞后会随轮询上下波动，不会是稳定 ~2 分钟。
- 关键证据在 A 侧同一时刻读到的数据：
  - A 本机 `now` ≈ `1797777357`（毫秒级）
  - A 看到的 **B** 的 `lastSeen` ≈ `1797777445` → B 写入的时间比 A 的当前时间**超前约 88 秒**
  - 即 B 的系统时钟比 A 快约 1–2 分钟（不同机器时钟没对齐）。
- 原在线判定：`now(B.local) - presence.lastSeen(A.local) <= 60s`。A 写入的是 A 时钟；B 用 B 时钟做减法；时钟差 >60s 时，A 明明在持续心跳，B 也永远判离线。

## 修复

在线判定不再依赖任何一台成员机器的时钟，改用 **Gitee 服务端时间**：

1. `CloudCommit` 增加 `createdAt`（Gitee 返回的提交时间）与 `serverAt`（本次 HTTP 响应的 `Date` 头，Gitee 服务端当前时间）。
2. `pollPresenceUnlocked` 不再使用心跳文件里的 `lastSeen` 做在线判断，而是计算：
   - `提交年龄 = serverAt - createdAt`
   - `本机看到的最后活动时间 = 本机 now - 提交年龄`
   - 写入本地 `presence.lastSeen = 本机 now - 提交年龄`
3. `center` / `buildStatus` 仍用 `本机 now - lastSeen <= 60s`，但这个 `lastSeen` 已经与本机/成员时钟无关：
   - 持续心跳 → 提交年龄始终很小 → 在线；
   - 成员真正停了 → 最后一次心跳的提交年龄随时间变大 → 60s 后离线；
   - B 断网很久后重连 → 看到的是旧提交，提交年龄很大 → 正确判离线（不会因为"刚拉到"就误判在线）。

测试：新增 `tests/integration/cloud-presence-skew.test.ts`：A 的心跳文件写 `lastSeen = 现在 - 5 分钟`、但 Gitee 提交发生在刚刚（模拟 A 机器时钟慢 5 分钟）；B 加入后应把 A 判为在线。全量 **335** 项通过。

## 影响与升级

- 所有成员升级到 **0.4.5** 并重启 DSH。**离线判定是每台机器各自算的**：B 看到 A 是否在线，取决于 B 的代码版本；B 不升级，A 升级也没用。A 侧看到 B 在线（因 B 时钟偏快）不代表 B 侧看到 A 正常。
- 在线窗口仍为 60s；心跳 20s、presence 轮询 15s 不变。
- 该修复只影响 Gitee 团队仓库路径（`cloud.ts`）；旧 Hub 兼容路径的 presence 仍按原逻辑（新队伍不用 Hub）。
- 旧 `presence` 文件格式不变，无需迁移；`lastSeen` 字段仍保留，但远端在线判断不再信它。
