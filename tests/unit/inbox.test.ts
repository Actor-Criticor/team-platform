import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, mkdirp, removeTree, writeFileAtomic } from '../../packages/platform/file.ts';
import { openStore } from '../../packages/core/store.ts';
import type { SqliteStore } from '../../packages/core/store.ts';
import { openCas } from '../../packages/core/cas.ts';
import type { ContentStore } from '../../packages/core/cas.ts';
import { WorkstateTracker, memoryPersistence } from '../../packages/core/workstate.ts';
import { SubmitService } from '../../packages/core/submit.ts';
import { silentLogger } from '../../packages/core/log.ts';
import type { Actor, Project, TeamEvent } from '../../packages/protocol/types.ts';
import type { EventBus } from '../../packages/protocol/contracts.ts';

type Ctx = { dir: string; store: SqliteStore; cas: ContentStore; tracker: WorkstateTracker; service: SubmitService };
const contexts: Ctx[] = [];

function setup(): Ctx {
  const dir = makeTempDir('team-inbox-');
  const root = path.join(dir, 'work');
  mkdirp(root);
  const store = openStore(path.join(dir, 'team.db'));
  const cas = openCas(path.join(dir, 'objects'), silentLogger());
  const project: Project = {
    projectId: 'p_abcd1234',
    name: '数模竞赛',
    createdAt: 1,
    leaderId: 'm_leader01',
    inviteSecret: 'secret',
    hubUrls: [],
    settings: {
      approvalDirs: [{ path: 'papers', approverId: 'm_leader01' }],
      stewards: [],
      snapshotIntervalMs: 600000,
      previewEnabled: false,
    },
  };
  store.putProject(project);
  for (const [memberId, displayName, role] of [
    ['m_leader01', '张宸', 'leader'],
    ['m_abcd1234', '李同学', 'member'],
    ['m_other001', '王同学', 'member'],
  ] as const) {
    store.putMember({
      projectId: project.projectId,
      memberId,
      displayName,
      role,
      deviceName: 'PC',
      publicKey: 'pk',
      joinedAt: 1,
      leftAt: null,
      status: 'active',
    });
  }
  const tracker = new WorkstateTracker({
    rootDir: root,
    projectId: project.projectId,
    store,
    cas,
    persistence: memoryPersistence(),
    log: silentLogger(),
  });
  let seq = 0;
  const bus: EventBus = {
    emit(type: string, payload: unknown, refs?: string[], actor?: Actor | null): TeamEvent {
      seq += 1;
      const event: TeamEvent = {
        eventId: String(seq).padStart(64, '0'),
        projectId: project.projectId,
        lamport: seq,
        origin: 'node_abcd1234',
        type,
        actor: actor ?? { kind: 'system', memberId: null, agentId: null },
        payload,
        refs: refs ?? [],
        createdAt: Date.now(),
        prevHash: null,
      };
      store.appendEvent(event);
      return event;
    },
    on: () => () => undefined,
    listeners: () => 0,
  };
  const service = new SubmitService({
    store,
    cas,
    bus,
    tracker,
    projectId: project.projectId,
    memberId: 'm_abcd1234',
    displayName: '李同学',
    log: silentLogger(),
  });
  const ctx = { dir, store, cas, tracker, service };
  contexts.push(ctx);
  writeFileAtomic(path.join(root, 'papers/main.tex'), '论文');
  return ctx;
}

afterEach(() => {
  for (const ctx of contexts.splice(0)) {
    ctx.tracker.stopWatching();
    try {
      ctx.store.close();
    } catch {
      // 已关闭
    }
    removeTree(ctx.dir);
  }
});

test('收件箱：审批人看到待审提交，其他人看不到', () => {
  const ctx = setup();
  const outcome = ctx.service.submit({ message: '论文初稿' });
  assert.equal(outcome.status, 'pending');
  const leaderInbox = ctx.service.inbox('m_leader01', Date.now());
  assert.equal(leaderInbox.counts.approvals, 1);
  assert.equal(leaderInbox.needDecision.approvals, 1);
  assert.match(leaderInbox.text, /审批请求 1 个/);
  assert.equal(leaderInbox.items[0].kind, 'submission');

  const otherInbox = ctx.service.inbox('m_abcd1234', Date.now());
  assert.equal(otherInbox.counts.approvals, 0, '自己提交的活不该出现在自己待办里');
});

test('收件箱按 8.2 模板输出离开时长与计数', () => {
  const ctx = setup();
  const now = 1_000_000;
  ctx.store.setPresence({
    memberId: 'm_leader01',
    projectId: 'p_abcd1234',
    state: 'present',
    connection: 'connected',
    lastSeen: now - 3 * 3600_000,
  });
  const inbox = ctx.service.inbox('m_leader01', now);
  assert.equal(inbox.awayForMs, 3 * 3600_000);
  assert.match(inbox.text, /你离开期间（3 小时/);
  assert.match(inbox.text, /消息 0 条 · 任务 0 个 · 审批请求 0 个 · 冲突 0 处/);
  assert.match(inbox.text, /需要你决定：审批 0 \/ 冲突 0/);
});

test('收件箱：队长不是默认审批人；不选审批人直接合入，选了谁只有谁看到', () => {
  const ctx = setup();

  // 不选审批人、路径也不在审批目录 → 直接合入
  writeFileAtomic(path.join(ctx.dir, 'work', 'code/auto.py'), 'a=1\n');
  const auto = ctx.service.submit({ message: '直接合入', paths: ['code/auto.py'] });
  assert.equal(auto.status, 'accepted');

  // 只选王同学当审批人 → 只有王同学看到；队长收件箱里没有审批
  writeFileAtomic(path.join(ctx.dir, 'work', 'code/review.py'), 'b=2\n');
  const pending = ctx.service.submit({ message: '待审', paths: ['code/review.py'], reviewers: ['m_other001'] });
  assert.equal(pending.status, 'pending');
  assert.equal(ctx.service.inbox('m_leader01', Date.now()).counts.approvals, 0, '队长不是默认审批人');
  assert.equal(ctx.service.inbox('m_other001', Date.now()).counts.approvals, 1);
});

test('收件箱：冲突按负责人或队长归属', () => {
  const ctx = setup();
  writeFileAtomic(path.join(ctx.dir, 'work', 'code/a.py'), 'v0');
  const first = ctx.service.submit({ message: 'v0', paths: ['code/a.py'] });
  assert.equal(first.status, 'accepted');
  const head = ctx.store.latestSnapshot('p_abcd1234')!;
  ctx.store.putSnapshot('p_abcd1234', {
    ...head,
    snapshotId: 'c'.repeat(64),
    parent: head.snapshotId,
    files: { 'code/a.py': { hash: ctx.cas.put('别人改的'), size: 4, mode: '100644' } },
  });
  writeFileAtomic(path.join(ctx.dir, 'work', 'code/a.py'), '我改的');
  const outcome = ctx.service.submit({ message: '撞车', paths: ['code/a.py'] });
  assert.equal(outcome.status, 'conflict');

  const leaderInbox = ctx.service.inbox('m_leader01', Date.now());
  assert.equal(leaderInbox.counts.conflicts, 1, '无负责人时冲突归队长');
  const memberInbox = ctx.service.inbox('m_abcd1234', Date.now());
  assert.equal(memberInbox.counts.conflicts, 0);
});
