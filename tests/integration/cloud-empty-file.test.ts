import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, mkdirp, readTextFile, removeTree, writeFileAtomic } from '../../packages/platform/file.ts';
import { createTeamd } from '../../apps/teamd/main.ts';
import type { Teamd } from '../../apps/teamd/main.ts';
import { createMockCloud } from './cloud-support.ts';
import { httpJson, repoDir, waitFor } from './support.ts';

type TestNode = { teamd: Teamd; url: string; dataDir: string; workspace: string };
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // 清场失败不影响测试结论
    }
  }
});

async function startNode(root: string, label: string): Promise<TestNode> {
  const dir = path.join(root, label);
  mkdirp(dir);
  const teamd = createTeamd({ dataDir: dir, port: 0, hubUrl: 'http://127.0.0.1:9', quiet: true, displayName: label, cloudPollMs: 800 });
  const info = await teamd.start();
  await teamd.ready;
  const node: TestNode = { teamd, url: info.url, dataDir: dir, workspace: teamd.config.workspaceDir };
  cleanups.push(async () => {
    try {
      await teamd.stop();
    } catch {
      // 已停止
    }
  });
  return node;
}

test('空文件：Gitee 拒绝空内容时仍能提交/审批/同步（团队仓库用哈希隐式表示 0 字节内容）', async () => {
  const cloud = await createMockCloud({ token: 'test-token' });
  cleanups.push(() => cloud.stop());
  const root = makeTempDir('team-cloud-empty-');
  cleanups.push(async () => removeTree(root));

  const a = await startNode(root, '甲');
  const created = await httpJson<{ project: { projectId: string }; invite: string }>(a.url, 'POST', '/api/projects', {
    name: '空文件审批',
    cloud: { repo: 'team/mailbox', token: 'test-token', apiBase: cloud.apiBase },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const projectId = created.data.project.projectId;
  const invite = created.data.invite;

  // 乙先加入（这样甲才能把"李同学"选成审批人）
  const b = await startNode(root, '乙');
  const joined = await httpJson(b.url, 'POST', '/api/join', { invite, displayName: '李同学' });
  assert.equal(joined.status, 200, JSON.stringify(joined.data));
  await waitFor('甲看到乙入队', 20_000, () => a.teamd.store.listMembers(projectId).length === 2);
  await waitFor('乙看到两人', 20_000, () => b.teamd.store.listMembers(projectId).length === 2);

  // 提交一个 0 字节文件 + 一个普通文件，审批人=乙
  writeFileAtomic(path.join(repoDir(a), 'notes/empty.txt'), '');
  writeFileAtomic(path.join(repoDir(a), 'notes/a.txt'), 'hello\n');
  const pending = await httpJson<{ status: string; submissionId: string; reviewers: string[] }>(
    a.url,
    'POST',
    `/api/projects/${projectId}/submit`,
    { message: '空文件 + 普通文件', reviewers: ['李同学'] },
  );
  assert.equal(pending.status, 200, JSON.stringify(pending.data));
  assert.equal(pending.data.status, 'pending', '选了审批人必须进入待审批');
  assert.deepEqual(pending.data.reviewers, [b.teamd.config.memberId]);
  const submissionId = pending.data.submissionId;

  // 关键：空文件不能让事件卡在 outbox。乙必须能收到这条待审批。
  await waitFor('乙收到待审批提交', 25_000, () => b.teamd.store.getSubmission(submissionId) !== null);
  const center = await httpJson<{ messages: Array<{ kind: string; payload?: { submissionId?: string } }> }>(
    b.url,
    'GET',
    '/api/center',
  );
  assert.equal(center.status, 200);
  assert.ok(
    center.data.messages.some((message) => message.kind === 'approval' && message.payload?.submissionId === submissionId),
    '审批人的消息中心应出现待审批卡片',
  );

  // 审批通过后：快照里有 0 字节文件；甲能拉到快照并落地空文件。
  const approved = await httpJson(b.url, 'POST', `/api/submissions/${submissionId}/approve`, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  await waitFor('甲收到审批后的快照', 25_000, () => {
    const latest = a.teamd.store.latestSnapshot(projectId);
    return latest !== null && latest.files['notes/empty.txt'] !== undefined;
  });
  const latest = a.teamd.store.latestSnapshot(projectId)!;
  const emptyEntry = latest.files['notes/empty.txt']!;
  assert.equal(emptyEntry.size, 0);
  assert.equal(emptyEntry.hash, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  await waitFor('甲拉到空文件内容', 10_000, () => a.teamd.cas.has(emptyEntry.hash));
  assert.equal(a.teamd.cas.get(emptyEntry.hash).length, 0);
  assert.equal(readTextFile(path.join(repoDir(a), 'notes/empty.txt')), '');

  // 云端不应出现空对象文件（Gitee 拒收空内容，空文件由哈希隐式表示）
  assert.equal(cloud.files.has(`objects/${emptyEntry.hash}`), false);

  // 乙本地也落地为空文件
  b.teamd.materializeSnapshot();
  assert.equal(readTextFile(path.join(repoDir(b), 'notes/empty.txt')), '');
  assert.equal(b.teamd.cas.get(emptyEntry.hash).length, 0);

  // 新成员加入：最新快照里含空文件，也必须能拉到并落地（不能因空内容卡住加入）
  const c = await startNode(root, '丙');
  const joinedC = await httpJson(c.url, 'POST', '/api/join', { invite, displayName: '丙' });
  assert.equal(joinedC.status, 200, JSON.stringify(joinedC.data));
  await waitFor('丙收到最新快照', 25_000, () => c.teamd.store.getSnapshot(projectId, latest.snapshotId!) !== null);
  await waitFor('丙拉到空文件', 10_000, () => c.teamd.cas.has(emptyEntry.hash));
  c.teamd.materializeSnapshot();
  assert.equal(readTextFile(path.join(repoDir(c), 'notes/empty.txt')), '');
  assert.equal(readTextFile(path.join(repoDir(c), 'notes/a.txt')), 'hello\n');

  // 同步状态恢复正常：outbox 清空、没有上传错误
  await waitFor('甲 outbox 清空', 20_000, () => a.teamd.store.outboxCount() === 0);
  const info = await httpJson<{ sync: { outbox: number; lastError: string | null } }>(
    a.url,
    'GET',
    '/api/project/cloud',
  );
  assert.equal(info.data.sync.outbox, 0);
  assert.equal(info.data.sync.lastError, null);
});
