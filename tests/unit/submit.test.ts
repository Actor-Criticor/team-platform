import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, mkdirp, removeTree, writeFileAtomic } from '../../packages/platform/file.ts';
import { openStore } from '../../packages/core/store.ts';
import type { SqliteStore } from '../../packages/core/store.ts';
import { openCas } from '../../packages/core/cas.ts';
import type { ContentStore } from '../../packages/core/cas.ts';
import { WorkstateTracker, memoryPersistence } from '../../packages/core/workstate.ts';
import { SubmitService, SubmitError } from '../../packages/core/submit.ts';
import { silentLogger } from '../../packages/core/log.ts';
import type { Actor, Project, TeamEvent } from '../../packages/protocol/types.ts';
import type { EventBus } from '../../packages/protocol/contracts.ts';

type Ctx = {
  dir: string;
  root: string;
  store: SqliteStore;
  cas: ContentStore;
  tracker: WorkstateTracker;
  service: SubmitService;
  events: TeamEvent[];
};

const contexts: Ctx[] = [];

function makeProject(): Project {
  return {
    projectId: 'p_abcd1234',
    name: '数模竞赛',
    createdAt: 1,
    leaderId: 'm_leader01',
    inviteSecret: 'secret12',
    hubUrls: [],
    settings: { approvalDirs: [], stewards: [], snapshotIntervalMs: 600000, previewEnabled: false },
  };
}

function setup(options: { approvalDirs?: { path: string; approverId: string }[]; stewards?: { path: string; memberId: string }[] } = {}): Ctx {
  const dir = makeTempDir('team-submit-');
  const root = path.join(dir, 'work');
  mkdirp(root);
  const store = openStore(path.join(dir, 'team.db'));
  const cas = openCas(path.join(dir, 'objects'), silentLogger());
  const project = makeProject();
  project.settings.approvalDirs = options.approvalDirs ?? [];
  project.settings.stewards = options.stewards ?? [];
  store.putProject(project);
  store.putMember({
    projectId: project.projectId,
    memberId: 'm_abcd1234',
    displayName: '张宸',
    role: 'leader',
    deviceName: 'ROG',
    publicKey: 'pk',
    joinedAt: 1,
    leftAt: null,
    status: 'active',
  });
  const tracker = new WorkstateTracker({
    rootDir: root,
    projectId: project.projectId,
    store,
    cas,
    persistence: memoryPersistence(),
    log: silentLogger(),
  });
  const events: TeamEvent[] = [];
  let seq = 0;
  const listeners: ((event: TeamEvent) => void)[] = [];
  const bus: EventBus = {
    emit(type: string, payload: unknown, refs?: string[], actor?: Actor | null): TeamEvent {
      seq += 1;
      const event: TeamEvent = {
        eventId: `${String(seq).padStart(64, '0')}`,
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
      events.push(event);
      store.appendEvent(event);
      for (const listener of listeners) listener(event);
      return event;
    },
    on(listener) {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    listeners: () => listeners.length,
  };
  const service = new SubmitService({
    store,
    cas,
    bus,
    tracker,
    projectId: project.projectId,
    memberId: 'm_abcd1234',
    displayName: '张宸',
    log: silentLogger(),
  });
  const ctx = { dir, root, store, cas, tracker, service, events };
  contexts.push(ctx);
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

test('首次提交：accepted，主干快照落库且 parent 为空', () => {
  const ctx = setup();
  writeFileAtomic(path.join(ctx.root, 'code/a.py'), 'print(1)\n');
  const outcome = ctx.service.submit({ message: '第一版' });
  assert.equal(outcome.status, 'accepted');
  const head = ctx.store.latestSnapshot('p_abcd1234');
  assert.ok(head !== null);
  assert.equal(head!.parent, null);
  assert.equal(head!.message, '第一版');
  assert.deepEqual(Object.keys(head!.files), ['code/a.py']);
  assert.equal(ctx.events.some((event) => event.type === 'snapshot.created'), true);
  assert.equal(ctx.events.some((event) => event.type === 'submit.accepted'), true);
});

test('提交必须写说明', () => {
  const ctx = setup();
  writeFileAtomic(path.join(ctx.root, 'a.txt'), 'a');
  assert.throws(() => ctx.service.submit({ message: '   ' }), SubmitError);
});

test('无变更时拒绝提交', () => {
  const ctx = setup();
  assert.throws(() => ctx.service.submit({ message: '空提交' }), /没有可提交的变更/);
});

test('第二次提交的 parent 指向第一个快照', () => {
  const ctx = setup();
  writeFileAtomic(path.join(ctx.root, 'a.txt'), 'v1');
  const first = ctx.service.submit({ message: 'v1' });
  assert.equal(first.status, 'accepted');
  writeFileAtomic(path.join(ctx.root, 'a.txt'), 'v2');
  const second = ctx.service.submit({ message: 'v2' });
  assert.equal(second.status, 'accepted');
  const head = ctx.store.latestSnapshot('p_abcd1234')!;
  const parent = ctx.store.getSnapshot('p_abcd1234', head.parent!)!;
  assert.equal(parent.files['a.txt']!.hash !== head.files['a.txt']!.hash, true);
  if (first.status === 'accepted') assert.equal(head.parent, first.snapshotId);
});

test('基线落后且同一文件被别人改过 → 冲突上报，主干不动', () => {
  const ctx = setup();
  writeFileAtomic(path.join(ctx.root, 'a.txt'), 'v0');
  const base = ctx.service.submit({ message: 'v0' });
  assert.equal(base.status, 'accepted');

  // 模拟别人在主干上改了 a.txt（直接写快照，不经过本机工作副本）
  const headBefore = ctx.store.latestSnapshot('p_abcd1234')!;
  const otherHash = ctx.cas.put('别人改的内容');
  ctx.store.putSnapshot('p_abcd1234', {
    ...headBefore,
    snapshotId: 'f'.repeat(64),
    parent: headBefore.snapshotId,
    files: { 'a.txt': { hash: otherHash, size: 9, mode: '100644' } },
  });

  writeFileAtomic(path.join(ctx.root, 'a.txt'), '我的改动');
  const outcome = ctx.service.submit({ message: '我的改动', paths: ['a.txt'] });
  assert.equal(outcome.status, 'conflict');
  if (outcome.status === 'conflict') {
    assert.equal(outcome.conflicts.length, 1);
    assert.match(outcome.message, /主干未被改动/);
    assert.equal(ctx.store.getConflict(outcome.conflictId)?.status, 'open');
  }
  // 主干仍然是别人的版本
  assert.equal(ctx.store.latestSnapshot('p_abcd1234')!.snapshotId, 'f'.repeat(64));
});

test('命中审批目录 → pending，approve 后落主干', () => {
  const ctx = setup({ approvalDirs: [{ path: 'papers', approverId: 'm_leader01' }] });
  writeFileAtomic(path.join(ctx.root, 'papers/main.tex'), '论文');
  const outcome = ctx.service.submit({ message: '论文初稿' });
  assert.equal(outcome.status, 'pending');
  assert.equal(ctx.store.latestSnapshot('p_abcd1234'), null);

  const submitted = ctx.store.listSubmissions('p_abcd1234', 'pending')[0]!;
  assert.deepEqual(submitted.reviewers, ['m_leader01']);
  const approved = ctx.service.approve(submitted.submissionId, 'm_leader01');
  assert.equal(approved.ok, true);
  assert.ok(ctx.store.latestSnapshot('p_abcd1234') !== null);
  assert.equal(ctx.store.getSubmission(submitted.submissionId)?.status, 'accepted');
});

test('显式 reviewers 也需要审批', () => {
  const ctx = setup();
  writeFileAtomic(path.join(ctx.root, 'a.txt'), 'a');
  const outcome = ctx.service.submit({ message: '请看一眼', reviewers: ['m_other001'] });
  assert.equal(outcome.status, 'pending');
  if (outcome.status === 'pending') assert.deepEqual(outcome.reviewers, ['m_other001']);
});

test('reject 理由可选（不填也能打回），拒绝后主干不变', () => {
  const ctx = setup({ approvalDirs: [{ path: '', approverId: 'm_leader01' }] });
  writeFileAtomic(path.join(ctx.root, 'a.txt'), 'a');
  const outcome = ctx.service.submit({ message: '全部要审批' });
  assert.equal(outcome.status, 'pending');
  const submission = ctx.store.listSubmissions('p_abcd1234', 'pending')[0]!;
  // 打回理由不是必填：具体沟通在团队自己的渠道里进行
  const withoutReason = ctx.service.reject(submission.submissionId, 'm_leader01', '');
  assert.equal(withoutReason.ok, true);
  assert.equal(ctx.store.getSubmission(submission.submissionId)?.status, 'rejected');
  assert.equal(ctx.store.latestSnapshot('p_abcd1234'), null);
});

test('冲突裁决 rejectA：保留主干，提交被打回', () => {
  const ctx = setup();
  writeFileAtomic(path.join(ctx.root, 'a.txt'), 'v0');
  ctx.service.submit({ message: 'v0' });
  const headBefore = ctx.store.latestSnapshot('p_abcd1234')!;
  ctx.store.putSnapshot('p_abcd1234', {
    ...headBefore,
    snapshotId: 'e'.repeat(64),
    parent: headBefore.snapshotId,
    files: { 'a.txt': { hash: ctx.cas.put('主干版本'), size: 10, mode: '100644' } },
  });
  writeFileAtomic(path.join(ctx.root, 'a.txt'), '我的版本');
  const outcome = ctx.service.submit({ message: '撞车了', paths: ['a.txt'] });
  assert.equal(outcome.status, 'conflict');
  if (outcome.status !== 'conflict') return;

  const resolved = ctx.service.resolveConflict(outcome.conflictId, 'rejectA', 'm_abcd1234');
  assert.equal(resolved.ok, true);
  assert.equal(ctx.store.latestSnapshot('p_abcd1234')!.snapshotId, 'e'.repeat(64));
  assert.equal(ctx.store.getSubmission(outcome.submissionId)?.status, 'rejected');
  assert.equal(ctx.store.getConflict(outcome.conflictId)?.resolution, 'rejectA');
});

test('冲突裁决 rejectB：采用后提交者版本', () => {
  const ctx = setup();
  writeFileAtomic(path.join(ctx.root, 'a.txt'), 'v0');
  ctx.service.submit({ message: 'v0' });
  const headBefore = ctx.store.latestSnapshot('p_abcd1234')!;
  ctx.store.putSnapshot('p_abcd1234', {
    ...headBefore,
    snapshotId: 'd'.repeat(64),
    parent: headBefore.snapshotId,
    files: { 'a.txt': { hash: ctx.cas.put('主干版本'), size: 10, mode: '100644' } },
  });
  writeFileAtomic(path.join(ctx.root, 'a.txt'), '我的版本');
  const outcome = ctx.service.submit({ message: '撞车了', paths: ['a.txt'] });
  if (outcome.status !== 'conflict') throw new Error('预期冲突');

  const resolved = ctx.service.resolveConflict(outcome.conflictId, 'rejectB', 'm_abcd1234');
  assert.equal(resolved.ok, true);
  const head = ctx.store.latestSnapshot('p_abcd1234')!;
  assert.equal(head.files['a.txt']!.hash, ctx.cas.put('我的版本'));
  assert.equal(head.parent, 'd'.repeat(64));
});

test('提交成功后基线推进，工作区不再显示变更', () => {
  const ctx = setup();
  writeFileAtomic(path.join(ctx.root, 'a.txt'), 'v1');
  ctx.service.submit({ message: 'v1' });
  assert.deepEqual(ctx.tracker.changes(), []);
  assert.equal(ctx.tracker.baseSnapshotId, ctx.store.latestSnapshot('p_abcd1234')!.snapshotId);
});
