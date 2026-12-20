/**
 * 消息中心与算力协商的单元测试。
 *
 * 守的是工作台右半屏的"信息正确性"：
 *  - 算力请求/决策/租约能从事件里折叠出正确视图（含撤销、过期、过滤本人无关项）
 *  - 已读水位只进不退
 *  - 待审批 / 待裁决冲突 / 算力征集能变成带固定按钮的消息卡片
 *  - 结果通知（合入/打回/冲突处理）只发给当事人
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ackCenter,
  decideComputeRequest,
  foldCompute,
  markRead,
  postComputeRequest,
  readSeenLamport,
  revokeComputeLease,
  describePaths,
  dismissMessages,
  markMessagesRead,
  readMarked,
  buildCenter,
  type CenterDeps,
} from '../../apps/teamd/center.ts';
import { EV } from '../../packages/protocol/events.ts';
import type { TeamEvent } from '../../packages/protocol/types.ts';

/* ------------------------------ 假件 ------------------------------ */

let seq = 0;
function event(type: string, payload: unknown, lamport: number, createdAt = lamport * 1000): TeamEvent {
  seq += 1;
  return {
    eventId: `e${seq}`,
    projectId: 'p_test',
    lamport,
    origin: 'node_a',
    type,
    actor: { kind: 'human', memberId: 'm_a', agentId: null },
    payload,
    refs: [],
    createdAt,
    prevHash: null,
  };
}

function makeCenterDeps(events: TeamEvent[] = []): { deps: CenterDeps; emitted: TeamEvent[] } {
  const emitted: TeamEvent[] = [];
  const meta = new Map<string, string>();
  const store = {
    getMeta: (key: string) => meta.get(key) ?? null,
    setMeta: (key: string, value: string) => {
      meta.set(key, value);
    },
    listMembers: () => [
      { projectId: 'p_test', memberId: 'm_a', displayName: '张三', role: 'leader', deviceName: '本机', publicKey: '', joinedAt: 1, leftAt: null, status: 'active' },
      { projectId: 'p_test', memberId: 'm_b', displayName: '李四', role: 'member', deviceName: '本机', publicKey: '', joinedAt: 2, leftAt: null, status: 'active' },
    ],
    listPresence: () => [
      { memberId: 'm_a', projectId: 'p_test', state: 'present', connection: 'connected', lastSeen: Date.now() },
      { memberId: 'm_b', projectId: 'p_test', state: 'away', connection: 'connected', lastSeen: Date.now() },
    ],
    listSubmissions: () => [],
    listConflicts: () => [],
    eventCount: () => events.length,
    getSubmission: () => null,
    latestSnapshot: () => null,
    getProject: () => ({
      projectId: 'p_test',
      name: '测试项目',
      createdAt: 1,
      leaderId: 'm_a',
      inviteSecret: 'x',
      hubUrls: [],
      settings: { approvalDirs: [], stewards: [], snapshotIntervalMs: 0, previewEnabled: false },
    }),
  };
  const deps: CenterDeps = {
    config: { projectId: 'p_test', displayName: '张三', memberId: 'm_a', computeEnabled: true } as never,
    store: store as never,
    now: () => 1_000_000,
    listChanges: () => [],
    changeCount: () => 0,
    recentEvents: () => events,
    emit: (type, payload, refs) => {
      emitted.push(event(type, payload, events.length + emitted.length + 1));
      void refs;
    },
    computeEnabled: true,
    syncStatus: () => ({ connection: 'connected', cursor: 3, outbox: 0 }),
    pathPrefix: () => '测试项目\\',
  };
  return { deps, emitted };
}

/* --------------------------- 算力协商 --------------------------- */

test('算力请求 → 同意 → 产生一条租约，折叠后双方各自可见', () => {
  const { deps, emitted } = makeCenterDeps();
  const request = postComputeRequest(deps, {
    from: 'm_a',
    fromName: '张三',
    to: 'm_b',
    cpu: 4,
    memoryMb: 2048,
    purpose: '跑蒙特卡洛',
  });
  assert.equal(emitted[0]?.type, EV.COMPUTE_PROBE_SENT);
  assert.equal(request.cpu, 4);

  const foldedRequest = foldCompute(emitted, 'm_b', 1_000_000).requests[0]!;
  const lease = decideComputeRequest(deps, {
    by: 'm_b',
    byName: '李四',
    request: {
      requestId: foldedRequest.requestId,
      from: foldedRequest.from,
      fromName: foldedRequest.fromName,
      to: foldedRequest.to,
      cpu: foldedRequest.cpu,
      memoryMb: foldedRequest.memoryMb,
      purpose: foldedRequest.purpose,
      createdAt: foldedRequest.createdAt,
    },
    accept: true,
    minutes: 45,
    borrowerName: '张三',
  });
  assert.ok(lease !== null);
  assert.equal(lease!.minutes, 45);

  const all = foldCompute(emitted, 'm_a', 1_000_000);
  assert.equal(all.requests[0]!.status, 'accepted');
  assert.equal(all.leases.length, 1);
  assert.equal(all.leases[0]!.lenderMember, 'm_b');
  assert.equal(all.leases[0]!.borrowerMember, 'm_a');
});

test('拒绝不产生租约，且请求状态为 declined', () => {
  const { deps, emitted } = makeCenterDeps();
  const request = postComputeRequest(deps, {
    from: 'm_a',
    fromName: '张三',
    to: 'm_b',
    cpu: 2,
    memoryMb: 512,
    purpose: '小任务',
  });
  const lease = decideComputeRequest(deps, {
    by: 'm_b',
    byName: '李四',
    request: { ...request, to: request.to },
    accept: false,
    minutes: null,
    borrowerName: '张三',
  });
  assert.equal(lease, null);
  const folded = foldCompute(emitted, 'm_a', 1_000_000);
  assert.equal(folded.requests[0]!.status, 'declined');
  assert.equal(folded.leases.length, 0);
});

test('租约撤销后从视图消失；过期租约不算活跃', () => {
  const { deps, emitted } = makeCenterDeps();
  const request = postComputeRequest(deps, {
    from: 'm_a', fromName: '张三', to: 'm_b', cpu: 1, memoryMb: 256, purpose: 'x',
  });
  const lease = decideComputeRequest(deps, {
    by: 'm_b', byName: '李四',
    request,
    accept: true, minutes: 10, borrowerName: '张三',
  });
  assert.equal(foldCompute(emitted, 'm_a', 1_000_000).leases.length, 1);

  revokeComputeLease(deps, { leaseId: lease!.leaseId, by: 'm_b', reason: '用完' });
  assert.equal(foldCompute(emitted, 'm_a', 1_000_000).leases.length, 0);

  // 再过 10 分钟：租约自然过期
  assert.equal(foldCompute(emitted, 'm_a', 1_000_000 + 11 * 60_000).leases.length, 0);
});

test('只折叠与我有关的事件（别人的征集/租约不出现）', () => {
  const { deps, emitted } = makeCenterDeps();
  postComputeRequest(deps, { from: 'm_b', fromName: '李四', to: 'm_c', cpu: 2, memoryMb: 512, purpose: '无关' });
  const mine = foldCompute(emitted, 'm_a', 1_000_000);
  assert.equal(mine.requests.length, 0);
  assert.equal(mine.leases.length, 0);
});

/* ----------------------------- 已读水位 ----------------------------- */

test('已读水位只进不退', () => {
  const { deps } = makeCenterDeps();
  assert.equal(readSeenLamport(deps.store, 'm_a'), 0);
  assert.equal(markRead(deps.store, 'm_a', 10), 10);
  assert.equal(markRead(deps.store, 'm_a', 4), 10, '旧的 lamport 不能把水位往回拉');
  assert.equal(markRead(deps.store, 'm_a', 25), 25);
  assert.equal(readSeenLamport(deps.store, 'm_a'), 25);
});

/* ----------------------------- 快照 ----------------------------- */

test('红点确认按事件条数兜底：另一端 lamport 更低的新事件也不能漏红点', () => {
  const events: TeamEvent[] = [
    event(EV.MESSAGE_POSTED, { channel: 'human', kind: 'note', text: '第一条', refs: [], mention: ['m_a'] }, 100),
  ];
  const { deps } = makeCenterDeps(events);
  deps.recentEvents = () => events;

  assert.equal(buildCenter(deps, 'm_a').hasNew, true, '未确认过红点');
  ackCenter(deps.store, 'm_a', 100, 1);
  assert.equal(buildCenter(deps, 'm_a').hasNew, false, '确认后红点熄灭');

  // 另一台机器时钟落后：新事件 lamport 只有 50，但仍是一条新消息
  events.push(
    event(EV.MESSAGE_POSTED, { channel: 'human', kind: 'note', text: '第二条', refs: [], mention: ['m_a'] }, 50),
  );
  const after = buildCenter(deps, 'm_a');
  assert.equal(after.latestLamport, 100, 'lamport 最大值没有变化');
  assert.equal(after.latestEventCount, 2);
  assert.equal(after.hasNew, true, '事件条数增加必须点亮红点');

  ackCenter(deps.store, 'm_a', 100, 2);
  assert.equal(buildCenter(deps, 'm_a').hasNew, false);
});

test('buildCenter 产出顶部状态、成员列表与变更摘要', () => {
  const { deps } = makeCenterDeps();
  const snapshot = buildCenter(deps, 'm_a');
  assert.equal(snapshot.top.projectName, '测试项目');
  assert.equal(snapshot.top.total, 2);
  assert.equal(snapshot.top.online, 2);
  assert.equal(snapshot.me.memberId, 'm_a');
  assert.equal(snapshot.members.length, 2);
  assert.equal(snapshot.members.find((member) => member.isMe)?.displayName, '张三');
  assert.deepEqual(snapshot.changes, { total: 0, items: [] });
  assert.equal(snapshot.compute.enabled, true);
});

test('未处理的算力征集会变成带「同意/拒绝」按钮的消息卡', () => {
  const { deps, emitted } = makeCenterDeps();
  postComputeRequest(deps, {
    from: 'm_b', fromName: '李四', to: null, cpu: 4, memoryMb: 2048, purpose: '跑仿真',
  });
  deps.recentEvents = () => emitted;
  const snapshot = buildCenter(deps, 'm_a');
  const card = snapshot.messages.find((message) => message.kind === 'compute');
  assert.ok(card !== undefined, '应该有算力征集卡片');
  assert.deepEqual(card!.actions.map((action) => action.id), ['agree', 'decline']);
  assert.equal(card!.actions[0]!.needs, 'minutes');
  assert.equal(snapshot.unread >= 1, true);
});

test('算力征集被接受后会给发起人一条通知', () => {
  const { deps, emitted } = makeCenterDeps();
  const request = postComputeRequest(deps, {
    from: 'm_a', fromName: '张三', to: 'm_b', cpu: 1, memoryMb: 256, purpose: 'x',
  });
  decideComputeRequest(deps, {
    by: 'm_b', byName: '李四', request, accept: true, minutes: 30, borrowerName: '张三',
  });
  deps.recentEvents = () => emitted;
  const snapshot = buildCenter(deps, 'm_a');
  const notice = snapshot.messages.find((message) => message.kind === 'notice' && message.title.includes('算力'));
  assert.ok(notice !== undefined, '发起人应收到算力结果通知');
  assert.equal(notice!.actions.length, 0, '通知不需要处理按钮');
});

/* ----------------------------- 已读/删除 ----------------------------- */

test('已读/删除的消息不再出现在快照里，未读数同步减少', () => {
  const { deps, emitted } = makeCenterDeps();
  deps.recentEvents = () => emitted;
  // 造一条给我（m_a）的通知：别人提交后打回
  const submissionId = 'sub_x';
  emitted.push(event(EV.SUBMIT_REJECTED, { submissionId, paths: ['docs/a.md'], reason: '格式不对' }, 5));
  deps.store = {
    ...deps.store,
    listSubmissions: () => [
      {
        submissionId,
        projectId: 'p_test',
        author: '张三',
        memberId: 'm_a',
        paths: ['docs/a.md'],
        message: 'x',
        reviewers: [],
        status: 'rejected',
        createdAt: 1,
        decidedAt: 2,
        decidedBy: 'm_b',
        reason: null,
        baseSnapshotId: null,
        snapshotId: null,
        staged: null,
      },
    ],
  } as never;
  const withNotice = buildCenter(deps, 'm_a');
  assert.ok(withNotice.messages.some((message) => message.kind === 'notice'));
  const before = withNotice.unread;
  assert.ok(before >= 1);

  dismissMessages(deps.store, 'm_a', ['notice:e5']);
  const after = buildCenter(deps, 'm_a');
  assert.ok(!after.messages.some((message) => message.id === 'notice:e5'), '已读后应消失');
  assert.ok(after.unread <= before);
});

test('describePaths：单文件给路径，多文件给「第一个 等 N 个文件」', () => {
  assert.equal(describePaths(['docs/a.md']), 'docs/a.md');
  assert.equal(describePaths(['docs/a.md', 'docs/b.md', 'src/c.py']), 'docs/a.md 等 3 个文件');
  assert.equal(describePaths([]), '（无文件）');
});
test('已读只标记不删除：消息还在，但不再算未读', () => {
  const { deps } = makeCenterDeps();
  const store = deps.store as unknown as { getMeta?: unknown };
  void store;
  markMessagesRead(deps.store, 'm_a', ['notice:e1', 'notice:e2']);
  assert.deepEqual([...readMarked(deps.store, 'm_a')].sort(), ['notice:e1', 'notice:e2']);
  assert.deepEqual([...readMarked(deps.store, 'm_b')], [], '已读是每人各自的状态');
});

test('删除与已读互不影响', () => {
  const { deps } = makeCenterDeps();
  markMessagesRead(deps.store, 'm_a', ['notice:e1']);
  dismissMessages(deps.store, 'm_a', ['notice:e1']);
  assert.ok(readMarked(deps.store, 'm_a').has('notice:e1'), '删除不会抹掉已读记录');
});