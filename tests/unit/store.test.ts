import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, mkdirp, removeTree } from '../../packages/platform/file.ts';
import { sha256Hex, canonicalJson } from '../../packages/platform/encoding.ts';
import { openStore } from '../../packages/core/store.ts';
import type { SqliteStore } from '../../packages/core/store.ts';
import { eventBodyOf } from '../../packages/protocol/validate.ts';
import type {
  Conflict,
  LedgerEntry,
  Manifest,
  PresenceRow,
  Project,
  Submission,
  TeamEvent,
  WorkEntry,
} from '../../packages/protocol/types.ts';

const dirs: string[] = [];
const stores: SqliteStore[] = [];

function newStore(): SqliteStore {
  const dir = makeTempDir('team-store-');
  dirs.push(dir);
  mkdirp(dir);
  const store = openStore(path.join(dir, 'team.db'));
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // 已关闭的库再关闭会抛错，测试清场可忽略
    }
  }
  for (const dir of dirs.splice(0)) removeTree(dir);
});

function ev(overrides: Partial<Omit<TeamEvent, 'eventId'>> = {}): TeamEvent {
  const body = {
    projectId: 'p_abcd1234',
    lamport: 1,
    origin: 'node_abcd1234',
    type: 'submit.accepted',
    actor: { kind: 'system' as const, memberId: null, agentId: null },
    payload: {},
    refs: [],
    createdAt: 1765432100000,
    prevHash: null,
    ...overrides,
  };
  const draft = { ...body, eventId: '' } as TeamEvent;
  return { ...draft, eventId: sha256Hex(canonicalJson(eventBodyOf(draft))) };
}

function manifest(overrides: Partial<Manifest> = {}): Manifest {
  return {
    snapshotId: 'a'.repeat(64),
    parent: null,
    author: 'm_abcd1234',
    message: '第一次提交',
    createdAt: 1765432100000,
    files: { 'code/a.py': { hash: 'b'.repeat(64), size: 12, mode: '100644' } },
    ...overrides,
  };
}

test('事件写入幂等：同 eventId 只留一行', () => {
  const store = newStore();
  const e = ev({ lamport: 1 });
  store.appendEvent(e);
  store.appendEvent(e);
  assert.equal(store.eventCount('p_abcd1234'), 1);
});

test('事件按 (lamport, origin) 排序，而非写入顺序', () => {
  const store = newStore();
  store.appendEvent(ev({ lamport: 3, origin: 'node_zzzz99' }));
  store.appendEvent(ev({ lamport: 1, origin: 'node_aaaa11' }));
  store.appendEvent(ev({ lamport: 2, origin: 'node_bbbb22' }));
  const order = store.latestEvents('p_abcd1234', 10).map((item) => item.lamport);
  assert.deepEqual(order, [1, 2, 3]);
  assert.equal(store.maxLamport('p_abcd1234'), 3);
  assert.deepEqual(store.eventsSince('p_abcd1234', 1, 10).map((item) => item.lamport), [2, 3]);
});

test('事件往返保真（payload/refs/actor）', () => {
  const store = newStore();
  const e = ev({
    type: 'conflict.detected',
    payload: { paths: ['code/a.py'], 中文: '值' },
    refs: ['snap:12', 'file:code/a.py'],
    actor: { kind: 'agent', memberId: 'm_abcd1234', agentId: 'a_abcd1234' },
  });
  store.appendEvent(e);
  const back = store.latestEvents('p_abcd1234', 1)[0];
  assert.deepEqual(back.payload, e.payload);
  assert.deepEqual(back.refs, e.refs);
  assert.deepEqual(back.actor, e.actor);
  assert.equal(store.getEventsByIds([e.eventId]).length, 1);
});

test('快照读写与 latest 取最新', () => {
  const store = newStore();
  const first = manifest({ snapshotId: '1'.repeat(64), createdAt: 100 });
  const second = manifest({ snapshotId: '2'.repeat(64), createdAt: 200, parent: first.snapshotId });
  store.putSnapshot('p_abcd1234', first);
  store.putSnapshot('p_abcd1234', second);
  assert.equal(store.latestSnapshot('p_abcd1234')?.snapshotId, second.snapshotId);
  assert.deepEqual(store.getSnapshot('p_abcd1234', first.snapshotId)?.files, first.files);
  assert.deepEqual(store.listSnapshots('p_abcd1234', 10).map((m) => m.snapshotId), [second.snapshotId, first.snapshotId]);
});

test('latestSnapshot 按主干叶子取：先插入最新快照、后补历史快照也不会拿错', () => {
  const store = newStore();
  const first = manifest({ snapshotId: '1'.repeat(64), createdAt: 100 });
  const second = manifest({ snapshotId: '2'.repeat(64), createdAt: 200, parent: first.snapshotId });
  const third = manifest({ snapshotId: '3'.repeat(64), createdAt: 300, parent: second.snapshotId });
  // 加入快路径：最新先落库，历史快照后台补，插入顺序与创建顺序相反
  store.putSnapshot('p_abcd1234', third);
  store.putSnapshot('p_abcd1234', first);
  assert.equal(store.latestSnapshot('p_abcd1234')?.snapshotId, third.snapshotId, '历史快照后插入不能顶掉主干头');

  store.putSnapshot('p_abcd1234', second);
  assert.equal(store.latestSnapshot('p_abcd1234')?.snapshotId, third.snapshotId);
  assert.deepEqual(
    store.listSnapshots('p_abcd1234', 10).map((m) => m.snapshotId),
    [third.snapshotId, second.snapshotId, first.snapshotId],
  );
});

test('工作副本条目增删改', () => {
  const store = newStore();
  const entry: WorkEntry = {
    path: 'code/a.py',
    hash: 'c'.repeat(64),
    size: 3,
    baseHash: null,
    baseSize: null,
    status: 'added',
    changedAt: 5,
  };
  store.upsertWorkEntry('p_abcd1234', entry);
  assert.equal(store.getWorkstate('p_abcd1234')[0].path, 'code/a.py');
  store.upsertWorkEntry('p_abcd1234', { ...entry, status: 'modified', changedAt: 9 });
  assert.equal(store.getWorkstate('p_abcd1234').length, 1);
  assert.equal(store.getWorkstate('p_abcd1234')[0].status, 'modified');
  store.deleteWorkEntry('p_abcd1234', 'code/a.py');
  assert.equal(store.getWorkstate('p_abcd1234').length, 0);
});

test('提交记录：状态过滤与更新', () => {
  const store = newStore();
  const sub: Submission = {
    submissionId: 's_abc12345',
    projectId: 'p_abcd1234',
    author: '张宸',
    memberId: 'm_abcd1234',
    paths: ['code/a.py'],
    message: '改参数',
    reviewers: [],
    status: 'pending',
    createdAt: 1,
    decidedAt: null,
    decidedBy: null,
    reason: null,
    baseSnapshotId: null,
    snapshotId: null,
    staged: manifest({ snapshotId: null }),
  };
  store.putSubmission(sub);
  assert.equal(store.listSubmissions('p_abcd1234', 'pending').length, 1);
  assert.equal(store.listSubmissions('p_abcd1234', 'accepted').length, 0);
  store.updateSubmission({ ...sub, status: 'accepted', snapshotId: 'd'.repeat(64) });
  const back = store.getSubmission('s_abc12345');
  assert.equal(back?.status, 'accepted');
  assert.equal(back?.staged?.files['code/a.py'].size, 12);
});

test('冲突记录与解决状态', () => {
  const store = newStore();
  const conflict: Conflict = {
    conflictId: 'c_abc12345',
    projectId: 'p_abcd1234',
    submissionId: 's_abc12345',
    paths: [{ path: 'code/a.py', base: null, head: null, mine: null }],
    stewardId: 'm_abcd1234',
    status: 'open',
    createdAt: 1,
    resolvedAt: null,
    resolution: null,
    resolvedBy: null,
  };
  store.putConflict(conflict);
  assert.equal(store.listConflicts('p_abcd1234', 'open').length, 1);
  store.updateConflict({ ...conflict, status: 'resolved', resolution: 'rejectB', resolvedAt: 2 });
  assert.equal(store.getConflict('c_abc12345')?.resolution, 'rejectB');
  assert.equal(store.listConflicts('p_abcd1234', 'open').length, 0);
});

test('台账按时间倒序，引用保真', () => {
  const store = newStore();
  const entry: LedgerEntry = {
    entryId: 'l_1',
    projectId: 'p_abcd1234',
    kind: 'param',
    body: '学习率用 0.01',
    refs: ['run:r_1'],
    author: '张宸',
    createdAt: 10,
    supersedes: null,
  };
  store.appendLedger(entry);
  store.appendLedger({ ...entry, entryId: 'l_2', createdAt: 20, body: '改成 0.005' });
  const list = store.listLedger('p_abcd1234');
  assert.equal(list[0].entryId, 'l_2');
  assert.deepEqual(list[1].refs, ['run:r_1']);
});

test('项目与成员：改名、离队、设置热更', () => {
  const store = newStore();
  const project: Project = {
    projectId: 'p_abcd1234',
    name: '数模竞赛',
    createdAt: 1,
    leaderId: 'm_abcd1234',
    inviteSecret: 'x'.repeat(8),
    hubUrls: ['http://127.0.0.1:7301'],
    settings: { approvalDirs: [], stewards: [], snapshotIntervalMs: 600000, previewEnabled: false },
  };
  store.putProject(project);
  assert.equal(store.getProject('p_abcd1234')?.name, '数模竞赛');
  store.updateProjectSettings('p_abcd1234', { ...project.settings, approvalDirs: [{ path: 'papers', approverId: 'm_abcd1234' }] });
  assert.equal(store.getProject('p_abcd1234')?.settings.approvalDirs.length, 1);
  store.putMember({
    projectId: 'p_abcd1234',
    memberId: 'm_abcd1234',
    displayName: '张宸',
    role: 'leader',
    deviceName: 'ROG',
    publicKey: 'pk',
    joinedAt: 1,
    leftAt: null,
    status: 'active',
  });
  store.renameMember('p_abcd1234', 'm_abcd1234', '张宸（队长）');
  assert.equal(store.getMember('p_abcd1234', 'm_abcd1234')?.displayName, '张宸（队长）');
  store.setMemberStatus('p_abcd1234', 'm_abcd1234', 'left');
  assert.equal(store.getMember('p_abcd1234', 'm_abcd1234')?.status, 'left');
  assert.equal(store.listProjects().length, 1);
});

test('身份与游标持久化', () => {
  const store = newStore();
  assert.equal(store.getIdentity(), null);
  store.setIdentity({ nodeId: 'node_abcd1234', memberId: 'm_abcd1234', publicKey: 'pk', privateKey: 'sk', createdAt: 1 });
  assert.equal(store.getIdentity()?.privateKey, 'sk');
  assert.equal(store.getCursor('p_abcd1234'), 0);
  store.setCursor('p_abcd1234', 42);
  assert.equal(store.getCursor('p_abcd1234'), 42);
});

test('发件箱：入队、取、标记已发', () => {
  const store = newStore();
  const e1 = ev({ lamport: 1 });
  const e2 = ev({ lamport: 2 });
  store.appendEvent(e1);
  store.appendEvent(e2);
  store.enqueueOutbox(e1.eventId);
  store.enqueueOutbox(e2.eventId);
  store.enqueueOutbox(e2.eventId);
  assert.equal(store.outboxCount(), 2);
  const batch = store.listOutbox(10);
  assert.equal(batch.length, 2);
  store.markOutboxSent(batch);
  assert.equal(store.outboxCount(), 0);
});

test('在场信息与运行记录', () => {
  const store = newStore();
  const row: PresenceRow = { memberId: 'm_abcd1234', projectId: 'p_abcd1234', state: 'present', connection: 'connected', lastSeen: 9 };
  store.setPresence(row);
  store.setPresence({ ...row, state: 'busy', lastSeen: 12 });
  const rows = store.listPresence('p_abcd1234');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'busy');
  store.putRun({
    runId: 'r_1',
    projectId: 'p_abcd1234',
    command: 'python code/a.py',
    codeFingerprint: 'f'.repeat(64),
    snapshotId: null,
    env: { runtime: 'python 3.13', packages: '', seed: null },
    startedAt: 1,
    endedAt: 2,
    exitCode: 0,
    outputHash: null,
    artifacts: [],
  });
  assert.equal(store.listRuns('p_abcd1234', 10)[0].runId, 'r_1');
});

test('内部 meta 表可存字符串键值', () => {
  const store = newStore();
  assert.equal(store.getMeta('k'), null);
  store.setMeta('k', 'v1');
  store.setMeta('k', 'v2');
  assert.equal(store.getMeta('k'), 'v2');
});
