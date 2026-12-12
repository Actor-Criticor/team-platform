import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { sleep } from '../../packages/platform/file.ts';
import { addNode, createCluster, httpJson, waitFor } from './support.ts';
import type { Cluster } from './support.ts';

const clusters: Cluster[] = [];

afterEach(async () => {
  for (const cluster of clusters.splice(0)) await cluster.stop();
});

test('断线期间的 5 个事件，重连后 30 秒内补齐', async () => {
  const cluster = await createCluster('offline');
  clusters.push(cluster);
  const a = await addNode(cluster, '甲');
  const created = await httpJson<{ project: { projectId: string }; invite: string }>(a.url, 'POST', '/api/projects', {
    name: '断线演练',
  });
  const projectId = created.data.project.projectId;

  const b = await addNode(cluster, '乙');
  await httpJson(b.url, 'POST', '/api/join', { invite: created.data.invite, displayName: '李同学' });
  const syncB = b.teamd.state().sync!;
  await waitFor('B 首次连上 Hub', 10_000, () => syncB.connection === 'connected');
  const before = b.teamd.store.eventCount(projectId);

  // 让 B 断网
  await syncB.stop();
  assert.equal(syncB.connection, 'disconnected');

  // A 在断线期间产生 5 个事件
  for (let index = 1; index <= 5; index += 1) {
    const appended = await httpJson(a.url, 'POST', `/api/projects/${projectId}/ledger`, {
      kind: 'pending',
      body: `离线期间第 ${index} 条待验证结论`,
      refs: [`file:notes/${index}.md`],
    });
    assert.equal(appended.status, 200, JSON.stringify(appended.data));
  }
  await sleep(300);

  // 重连（真实等待不超过 30 秒）
  await syncB.start();
  await waitFor('B 补齐 5 个事件', 30_000, () => b.teamd.store.eventCount(projectId) >= before + 5);
  const ledgerBody = b.teamd.store.listLedger(projectId).map((entry) => entry.body);
  assert.equal(ledgerBody.some((body) => body.includes('第 5 条')), true);
  assert.equal(b.teamd.eventLog.verifyChain(projectId).ok, true);
  assert.equal(syncB.status().connection, 'connected');
});
