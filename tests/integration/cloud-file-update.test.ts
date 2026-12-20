import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, mkdirp, readTextFile, removeFile, removeTree, writeFileAtomic } from '../../packages/platform/file.ts';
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
  const teamd = createTeamd({ dataDir: dir, port: 0, hubUrl: 'http://127.0.0.1:9', quiet: true, displayName: label, cloudPollMs: 500 });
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

test('修改已有文件：更新仓库安全同步；本地未修改的旧文件更新到新版本，本地改过的绝不被覆盖', async () => {
  const cloud = await createMockCloud({ token: 'test-token' });
  cleanups.push(() => cloud.stop());
  const root = makeTempDir('team-cloud-update-');
  cleanups.push(async () => removeTree(root));

  const a = await startNode(root, '甲');
  const created = await httpJson<{ project: { projectId: string }; invite: string }>(a.url, 'POST', '/api/projects', {
    name: '修改同步',
    cloud: { repo: 'team/mailbox', token: 'test-token', apiBase: cloud.apiBase },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const projectId = created.data.project.projectId;
  const invite = created.data.invite;

  const b = await startNode(root, '乙');
  const joined = await httpJson(b.url, 'POST', '/api/join', { invite, displayName: '李同学' });
  assert.equal(joined.status, 200, JSON.stringify(joined.data));

  // v1：新增文件
  writeFileAtomic(path.join(repoDir(a), 'notes/shared.txt'), 'v1\n');
  const first = await httpJson<{ status: string; snapshotId: string }>(a.url, 'POST', `/api/projects/${projectId}/submit`, {
    message: 'v1',
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.status, 'accepted');
  await waitFor('乙收到 v1 快照', 20_000, () => b.teamd.store.latestSnapshot(projectId)?.snapshotId === first.data.snapshotId);
  await waitFor('乙拉到 v1 内容', 20_000, () => {
    const latest = b.teamd.store.latestSnapshot(projectId);
    const hash = latest?.files['notes/shared.txt']?.hash;
    return hash !== undefined && b.teamd.cas.has(hash);
  });

  const pull1 = await httpJson<{ materialized: number }>(b.url, 'POST', `/api/projects/${projectId}/pull`, {});
  assert.equal(pull1.status, 200, JSON.stringify(pull1.data));
  assert.equal(readTextFile(path.join(repoDir(b), 'notes/shared.txt')), 'v1\n');
  assert.deepEqual(b.teamd.state().submit?.listChanges() ?? [], []);

  // v2：修改已有文件
  writeFileAtomic(path.join(repoDir(a), 'notes/shared.txt'), 'v2\n');
  const second = await httpJson<{ status: string; snapshotId: string }>(a.url, 'POST', `/api/projects/${projectId}/submit`, {
    message: 'v2',
  });
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(second.data.status, 'accepted');
  await waitFor('乙收到 v2 快照', 20_000, () => b.teamd.store.latestSnapshot(projectId)?.snapshotId === second.data.snapshotId);
  await waitFor('乙拉到 v2 内容', 20_000, () => {
    const latest = b.teamd.store.latestSnapshot(projectId);
    const hash = latest?.files['notes/shared.txt']?.hash;
    return hash !== undefined && b.teamd.cas.has(hash);
  });

  // 本地未改过：点「更新仓库」应把旧的 v1 更新为 v2，而不是因为文件已存在就跳过
  const pull2 = await httpJson<{ materialized: number }>(b.url, 'POST', `/api/projects/${projectId}/pull`, {});
  assert.equal(pull2.status, 200, JSON.stringify(pull2.data));
  assert.equal(readTextFile(path.join(repoDir(b), 'notes/shared.txt')), 'v2\n');
  assert.deepEqual(b.teamd.state().submit?.listChanges() ?? [], [], '同步到 v2 后不应留下假变更');

  // 远端删除：本地未改过的旧文件在「更新仓库」时删除，且不留下假的删除变更
  writeFileAtomic(path.join(repoDir(a), 'notes/todelete.txt'), 'bye\n');
  const withFile = await httpJson<{ status: string; snapshotId: string }>(a.url, 'POST', `/api/projects/${projectId}/submit`, {
    message: '加一个待删文件',
  });
  assert.equal(withFile.data.status, 'accepted');
  await waitFor('乙收到待删文件快照', 20_000, () => b.teamd.store.latestSnapshot(projectId)?.snapshotId === withFile.data.snapshotId);
  await waitFor('乙拉到待删文件内容', 20_000, () => {
    const latest = b.teamd.store.latestSnapshot(projectId);
    const hash = latest?.files['notes/todelete.txt']?.hash;
    return hash !== undefined && b.teamd.cas.has(hash);
  });
  await httpJson(b.url, 'POST', `/api/projects/${projectId}/pull`, {});
  assert.equal(readTextFile(path.join(repoDir(b), 'notes/todelete.txt')), 'bye\n');

  removeFile(path.join(repoDir(a), 'notes/todelete.txt'));
  const withoutFile = await httpJson<{ status: string; snapshotId: string }>(a.url, 'POST', `/api/projects/${projectId}/submit`, {
    message: '删除',
  });
  assert.equal(withoutFile.data.status, 'accepted');
  await waitFor('乙收到删除快照', 20_000, () => b.teamd.store.latestSnapshot(projectId)?.snapshotId === withoutFile.data.snapshotId);
  await httpJson(b.url, 'POST', `/api/projects/${projectId}/pull`, {});
  await waitFor('乙工作副本删除旧文件', 10_000, () => {
    try {
      readTextFile(path.join(repoDir(b), 'notes/todelete.txt'));
      return false;
    } catch {
      return true;
    }
  });
  assert.deepEqual(b.teamd.state().submit?.listChanges() ?? [], [], '远端删除同步后不应留下假删除');

  // 本地改成 v3，同时 A 提交 v4：pull 不能覆盖本地修改，并应保留为本地变更等待冲突处理
  writeFileAtomic(path.join(repoDir(b), 'notes/shared.txt'), 'v3 local\n');
  writeFileAtomic(path.join(repoDir(a), 'notes/shared.txt'), 'v4\n');
  const third = await httpJson<{ status: string; snapshotId: string }>(a.url, 'POST', `/api/projects/${projectId}/submit`, {
    message: 'v4',
  });
  assert.equal(third.status, 200, JSON.stringify(third.data));
  await waitFor('乙收到 v4 快照', 20_000, () => b.teamd.store.latestSnapshot(projectId)?.snapshotId === third.data.snapshotId);
  await waitFor('乙拉到 v4 内容', 20_000, () => {
    const latest = b.teamd.store.latestSnapshot(projectId);
    const hash = latest?.files['notes/shared.txt']?.hash;
    return hash !== undefined && b.teamd.cas.has(hash);
  });
  const pull3 = await httpJson<{ materialized: number }>(b.url, 'POST', `/api/projects/${projectId}/pull`, {});
  assert.equal(pull3.status, 200, JSON.stringify(pull3.data));
  assert.equal(readTextFile(path.join(repoDir(b), 'notes/shared.txt')), 'v3 local\n', '本地修改不能被远端覆盖');
  const changes = b.teamd.state().submit?.listChanges() ?? [];
  assert.equal(changes.some((item) => item.path === 'notes/shared.txt' && item.status === 'modified'), true);
});

test('审批人本机已有旧版本时：审批通过后未修改的旧文件更新到新版本，不留下假变更', async () => {
  const cloud = await createMockCloud({ token: 'test-token' });
  cleanups.push(() => cloud.stop());
  const root = makeTempDir('team-cloud-approve-update-');
  cleanups.push(async () => removeTree(root));

  const a = await startNode(root, '甲');
  const created = await httpJson<{ project: { projectId: string }; invite: string }>(a.url, 'POST', '/api/projects', {
    name: '审批修改',
    cloud: { repo: 'team/mailbox', token: 'test-token', apiBase: cloud.apiBase },
  });
  const projectId = created.data.project.projectId;
  const invite = created.data.invite;
  const b = await startNode(root, '乙');
  await httpJson(b.url, 'POST', '/api/join', { invite, displayName: '李同学' });
  await waitFor('甲看到乙入队', 20_000, () => a.teamd.store.listMembers(projectId).length === 2);
  await waitFor('乙看到两人', 20_000, () => b.teamd.store.listMembers(projectId).length === 2);

  // v1 先同步给乙
  writeFileAtomic(path.join(repoDir(a), 'notes/shared.txt'), 'v1\n');
  const v1 = await httpJson<{ snapshotId: string }>(a.url, 'POST', `/api/projects/${projectId}/submit`, { message: 'v1' });
  assert.equal(v1.status, 200, JSON.stringify(v1.data));
  await waitFor('乙收到 v1 快照', 20_000, () => b.teamd.store.latestSnapshot(projectId)?.snapshotId === v1.data.snapshotId);
  await waitFor('乙拉到 v1 内容', 20_000, () => {
    const hash = b.teamd.store.latestSnapshot(projectId)?.files['notes/shared.txt']?.hash;
    return hash !== undefined && b.teamd.cas.has(hash);
  });
  await httpJson(b.url, 'POST', `/api/projects/${projectId}/pull`, {});
  assert.equal(readTextFile(path.join(repoDir(b), 'notes/shared.txt')), 'v1\n');

  // A 改 v2 并由乙审批
  writeFileAtomic(path.join(repoDir(a), 'notes/shared.txt'), 'v2\n');
  const pending = await httpJson<{ status: string; submissionId: string }>(a.url, 'POST', `/api/projects/${projectId}/submit`, {
    message: 'v2 待审批',
    reviewers: ['李同学'],
  });
  assert.equal(pending.data.status, 'pending');
  const submissionId = pending.data.submissionId;
  await waitFor('乙收到待审批', 20_000, () => b.teamd.store.getSubmission(submissionId) !== null);
  const approved = await httpJson(b.url, 'POST', `/api/submissions/${submissionId}/approve`, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.data));

  // 乙本机的 v1 是未修改的旧基线：审批后应更新到 v2，且不留假变更
  assert.equal(readTextFile(path.join(repoDir(b), 'notes/shared.txt')), 'v2\n');
  assert.deepEqual(b.teamd.state().submit?.listChanges() ?? [], []);
});
