import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readTextFile, writeFileAtomic } from '../../packages/platform/file.ts';
import { addNode, createCluster, httpJson, repoDir, waitFor } from './support.ts';
import type { Cluster, Node } from './support.ts';

const clusters: Cluster[] = [];

afterEach(async () => {
  for (const cluster of clusters.splice(0)) await cluster.stop();
});

async function setupTwoNodes(): Promise<{
  cluster: Cluster;
  a: Node;
  b: Node;
  projectId: string;
  firstSnapshot: string;
}> {
  const cluster = await createCluster('lost');
  clusters.push(cluster);
  const a = await addNode(cluster, '甲');
  const created = await httpJson<{ project: { projectId: string }; invite: string }>(a.url, 'POST', '/api/projects', {
    name: '数模竞赛',
  });
  const projectId = created.data.project.projectId;

  writeFileAtomic(path.join(repoDir(a), 'code/model.py'), 'v1\n');
  const submitted = await httpJson<{ status: string; snapshotId: string }>(a.url, 'POST', `/api/projects/${projectId}/submit`, {
    message: 'v1',
  });
  assert.equal(submitted.data.status, 'accepted');

  const b = await addNode(cluster, '乙');
  const joined = await httpJson(b.url, 'POST', '/api/join', {
    invite: created.data.invite,
    displayName: '李同学',
  });
  assert.equal(joined.status, 200, JSON.stringify(joined.data));
  await waitFor('B 拿到首个快照与文件', 15_000, () => {
    b.teamd.materializeSnapshot();
    const head = b.teamd.store.latestSnapshot(projectId);
    if (head === null) return false;
    try {
      return readTextFile(path.join(repoDir(b), 'code/model.py')) === 'v1\n';
    } catch {
      return false;
    }
  });
  return { cluster, a, b, projectId, firstSnapshot: submitted.data.snapshotId };
}

test('丢更新防护：B 基于旧版提交 → 冲突上报，主干保留先到版本', async () => {
  const { cluster, a, b, projectId, firstSnapshot } = await setupTwoNodes();

  // A 先提交第二版
  writeFileAtomic(path.join(repoDir(a), 'code/model.py'), 'v2 from A\n');
  const second = await httpJson<{ status: string; snapshotId: string }>(a.url, 'POST', `/api/projects/${projectId}/submit`, {
    message: 'v2 by A',
  });
  assert.equal(second.data.status, 'accepted');
  assert.notEqual(second.data.snapshotId, firstSnapshot);

  // B 在同一个文件上基于旧基线改并提交 → 必须冲突
  writeFileAtomic(path.join(repoDir(b), 'code/model.py'), 'v2 from B\n');
  assert.notEqual(b.teamd.store.latestSnapshot(projectId)?.snapshotId, second.data.snapshotId, 'B 的本地视图仍是旧快照');

  const attempt = await httpJson<{ ok: boolean; status: string; conflictId: string; message: string }>(
    b.url,
    'POST',
    `/api/projects/${projectId}/submit`,
    { message: 'v2 by B' },
  );
  assert.equal(attempt.status, 409);
  assert.equal(attempt.data.status, 'conflict');
  assert.match(attempt.data.message, /主干未被改动/);
  const conflictId = attempt.data.conflictId;

  // 两台机器的主干都还是 A 的版本
  await waitFor('A 的主干稳定在第二版', 10_000, () => a.teamd.store.latestSnapshot(projectId)?.snapshotId === second.data.snapshotId);
  await waitFor('B 的主干也同步到第二版', 15_000, () => b.teamd.store.latestSnapshot(projectId)?.snapshotId === second.data.snapshotId);
  const headManifest = a.teamd.store.latestSnapshot(projectId)!;
  assert.equal(a.teamd.cas.get(headManifest.files['code/model.py']!.hash).toString('utf8'), 'v2 from A\n');

  // 队长在冲突列表里能看到，并「打回后提交者」
  await waitFor('A 收到冲突记录', 15_000, () => a.teamd.store.getConflict(conflictId) !== null);
  const conflictList = await httpJson<{ conflicts: { conflictId: string }[] }>(
    a.url,
    'GET',
    `/api/projects/${projectId}/conflicts?status=open`,
  );
  assert.equal(conflictList.data.conflicts.some((item) => item.conflictId === conflictId), true);

  const resolved = await httpJson<{ ok: boolean; message: string }>(a.url, 'POST', `/api/conflicts/${conflictId}/resolve`, {
    action: 'rejectA',
  });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.data));
  assert.equal(resolved.data.ok, true);
  assert.equal(a.teamd.store.latestSnapshot(projectId)?.snapshotId, second.data.snapshotId, '裁决后主干不变');

  // B 基于最新版重改：先回到主干内容（拉取后基线推进），再改，再提交 → 成功
  writeFileAtomic(path.join(repoDir(b), 'code/model.py'), 'v2 from A\n');
  const pulled = await httpJson<{ ok: boolean }>(b.url, 'POST', `/api/projects/${projectId}/pull`, undefined);
  assert.equal(pulled.status, 200);

  writeFileAtomic(path.join(repoDir(b), 'code/model.py'), 'v3 from B\n');
  const retry = await httpJson<{ status: string }>(b.url, 'POST', `/api/projects/${projectId}/submit`, {
    message: 'v3 by B（基于最新版）',
  });
  assert.equal(retry.data.status, 'accepted', JSON.stringify(retry.data));
  await waitFor('A 收到 B 的第三版', 15_000, () => {
    const head = a.teamd.store.latestSnapshot(projectId);
    return head !== null && a.teamd.cas.get(head.files['code/model.py']!.hash).toString('utf8') === 'v3 from B\n';
  });
  assert.equal(cluster.hub.eventsOf(projectId).length > 0, true);
});
