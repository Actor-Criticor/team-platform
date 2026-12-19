# CR-006：空文件导致团队仓库同步卡死（v0.4.1 修复）

> 状态：**已修复并发布 v0.4.1（2026-12-19）**。
> 现象：A 提交文件并选择队友 B 审批，B 的收件箱/消息中心收不到待审批；A 本机显示提交成功但始终 pending。

## 1. 根因

- 真实 Gitee Contents API **拒绝 0 字节内容**：`POST/PUT /contents/...` 传空 base64 返回
  `HTTP 400 {"messages":["content is empty"]}`。
- 提交的文件恰好是 0 字节（`杨茁是傻子.txt`，0 字节）。
- 云同步引擎在写事件文件之前，必须先上传该事件涉及的所有内容对象；空文件对象上传失败 →
  该事件永远写不出去 → `outbox` 里的事件（包括 `submit.requested`）一直卡住 →
  队友那边没有事件可拉，自然收不到审批。
- 失败只记录在 `sync.lastError`（「上传内容失败：写入团队仓库失败（HTTP 400）：…content is empty」）；
  顶栏连接点仍显示"已连接"，用户看不出原因。

## 2. 修复

1. **空文件由哈希隐式表示，不上传对象**
   - 空内容的 SHA-256 固定为 `e3b0c442…b855`；`CloudBlobTransport.putBlob()` 遇到 0 字节时只写本地 meta `empty`，不发 Gitee 请求。
   - `getBlob()` 对空哈希直接返回 `Buffer.alloc(0)`（远端没有也不会有这个对象）。
   - `hasBlobs()` 把空哈希视为"远端已有"，避免每次重试都尝试上传。
   - 结果：0 字节文件可正常提交、审批、同步、加入落地；云端也不占一个永远传不上去的对象。
2. **失败可见**
   - 顶栏连接点：`connection==='connected'` 但 `lastError` 非空时也变红；`在线 n/m · 同步异常`，`title` 显示原因。
   - 「团队仓库」只读弹窗：有 `lastError` 时优先显示「同步异常（原因）」，不再显示"已连接"。
3. **一致性小修**
   - `/api/status` 的 `submissions.pendingForMe` 改用收件箱口径（指定审批人 + 目录审批策略），与消息中心一致。
4. **诊断改进**
   - 内容对象写入失败时，错误信息带上 `objects/<hash>` 和字节数，方便定位是哪个文件。

## 3. 测试

- 假 Gitee 现在与真实 Gitee 一致：**拒绝空内容**（400 `content is empty`）。
- 新增 `tests/integration/cloud-empty-file.test.ts`：
  - A 提交「空文件 + 普通文件」并指定 B 审批；
  - B 收到 `submit.requested`、消息中心出现审批卡；
  - B 批准后 A 收到快照，空文件 `size=0`、哈希为空哈希、落地为空文件；
  - 新成员 C 加入时最新快照含空文件也能拉取/落地；
  - 云端不存在空对象；A 的 outbox 清空且 `lastError=null`。
- 全量 **323** 项测试通过。

## 4. 真实 Gitee 验证

- 用出问题的真实项目（`国赛`，Gitee 私有仓库 `actor-critic-gitee/testing`）验证：
  - 更新到 0.4.1 并重启 teamd 后，`outbox` 从 3 变为 0、`lastError` 清空；
  - Gitee 上出现该事件文件，解析确认包含 `submit.requested`，`reviewers` 为 B 的 memberId，路径为 `杨茁是傻子.txt`。
- 队友 B 的机器也需升级到 0.4.1 才能完成审批（0.4.0 的 `getBlob(空哈希)` 会去 Gitee 找不存在的对象，审批时缺内容）。

## 5. 升级

- 所有成员升级到 **0.4.1**（DSH 插件不自动更新）。
- 已装 0.4.0：先关团队开关 / 退出 DSH，再用新 tgz 或本地包安装，重启 DSH。
- 升级后卡住的 outbox 会自动重试推送（最多一个轮询周期）；无需重新提交。
