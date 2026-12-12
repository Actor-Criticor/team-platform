import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readTextFile, writeFileAtomic } from '../../packages/platform/file.ts';
import { addNode, createCluster, httpJson, repoDir, waitFor } from './support.ts';
import type { Cluster } from './support.ts';

const clusters: Cluster[] = [];

afterEach(async () => {
  for (const cluster of clusters.splice(0)) await cluster.stop();
});

test('两台机器同步：A 提交，B 收到快照与文件内容', async () => {
  const cluster = await createCluster('sync');
  clusters.push(cluster);
  const a = await addNode(cluster, '甲');
  const created = await httpJson<{ project: { projectId: string }; invite: string }>(a.url, 'POST', '/api/projects', {
    name: '数模竞赛',
  });
  assert.equal(created.status, 200);
  const projectId = created.data.project.projectId;
  const invite = created.data.invite;
  assert.match(invite, /^TEAM1:/);

  writeFileAtomic(path.join(repoDir(a), 'code/a.py'), 'print("hello")\n');
  const submitted = await httpJson(a.url, 'POST', `/api/projects/${projectId}/submit`, { message: '第一版' });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.data));
  assert.equal(submitted.data.status, 'accepted');
  const snapshotId = submitted.data.snapshotId as string;

  // 事件先到 Hub
  await waitFor('Hub 收到快照事件', 10_000, () => cluster.hub.stats().events >= 2);

  const b = await addNode(cluster, '乙');
  const joined = await httpJson(b.url, 'POST', '/api/join', { invite, displayName: '李同学' });
  assert.equal(joined.status, 200, JSON.stringify(joined.data));
  assert.equal(joined.data.joined, true);

  await waitFor('B 收到快照', 15_000, () => b.teamd.store.getSnapshot(projectId, snapshotId) !== null);
  const manifest = b.teamd.store.getSnapshot(projectId, snapshotId)!;
  const hash = manifest.files['code/a.py']!.hash;
  await waitFor('B 拉到文件内容', 15_000, () => b.teamd.cas.has(hash));
  assert.equal(b.teamd.cas.get(hash).toString('utf8'), 'print("hello")\n');

  await waitFor('B 工作副本落地文件', 15_000, () => {
    b.teamd.materializeSnapshot();
    try {
      return readTextFile(path.join(repoDir(b), 'code/a.py')) === 'print("hello")\n';
    } catch {
      return false;
    }
  });

  // 成员名单也同步过去了（事件回放）
  await waitFor('B 看到两名成员', 10_000, () => b.teamd.store.listMembers(projectId).length === 2);
  const names = b.teamd.store.listMembers(projectId).map((member) => member.displayName).sort();
  assert.deepEqual(names, ['李同学', '甲'].sort());

  // 事件链完整
  assert.equal(a.teamd.eventLog.verifyChain(projectId).ok, true);
  assert.equal(b.teamd.eventLog.verifyChain(projectId).ok, true);
});
