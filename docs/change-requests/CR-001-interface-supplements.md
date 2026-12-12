# CR-001：接口补充（remind 端点 / pull 推进基线 / 清单进对象库 / Hub 回执细化）

- 提出：实现 T-D2、T-C2、T-B2 时发现契约缺口
- 状态：已实现，待人工评审
- 影响：`docs/contracts/02-protocol.md`、`01-data-model.md`，`packages/core/cas.ts`、`packages/sync/client.ts`、`packages/hub/server.ts`、`apps/teamd/http.ts`

## 1. 背景

施工方案 4.5 只列了主路径接口，落地时有四处不写清楚会直接导致「看起来成功、实际丢数据」：

1. 审批人没有「催一下」的手段，只能靠人喊；但催办必须是**只提醒**，不能顺手把提交放过去。
2. `POST /api/projects/:pid/pull` 若只拉事件不推进基线，用户会陷入「永远显示全部文件都改过」。
3. 清单单独存 `manifests/` 时，`cas.has(manifestHash)` 恒为 false，同步端因此跳过清单，快照永远同步不过去。
4. Hub 收到非法事件只 `continue`，却照样回 200，发送方把整批标记成已送达——事件就这样静默消失。

## 2. 变更内容

| 变更 | 具体做法 | 为什么不能省 |
| --- | --- | --- |
| 新增 `POST /api/submissions/:id/remind`、MCP `team_remind` | 只发提醒事件，不改提交状态 | 不改状态是安全底线：提醒 ≠ 批准 |
| `pull` 先 `refresh()` 再判「无本地改动」才 `setBase(latest)` | 响应返回 `{updated, materialized, base}` | 先重扫才能区分「真没改」和「库里是旧行」；有本地改动时推进基线会把改动洗掉 |
| 清单与文件块共用对象库 | `putManifest = put(canonicalJson)`，删 `manifestsDir`，`stats()` 只留 `{objects, bytes}` | 清单能被 `has/get` 才能随 blob 一起过 Hub |
| Hub `/relay/events` 回 `{accepted, acceptedIds, rejected}`，客户端只标记 `acceptedIds` | 被拒事件留 outbox 并 warn | 否则一条非法事件永久丢失且无人知晓 |

## 3. 兼容性

- 纯增量：老客户端忽略 `acceptedIds` 时退化为「全部标记」，行为与之前一致（但会重现丢事件风险，故 `docs/contracts` 已写明必须读 `acceptedIds`）。
- 数据迁移：`manifests/` 目录废弃，旧数据不需要迁移——快照在 `snapshots` 表里已有 `snapshotId`，重新 `putManifest` 即可重建对象。

## 4. 验收

```powershell
node --test "tests/integration/reconnect.test.ts"    # 离线事件必须到齐（按类型断言，不数总数）
node --test "tests/integration/lost-update.test.ts"  # pull 推进基线后重提交应 accepted
node --test "tests/unit/cas.test.ts" "tests/unit/blob.test.ts"
```
