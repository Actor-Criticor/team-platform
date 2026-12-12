import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFileAtomic } from '../../packages/platform/file.ts';
import { createSilentHub } from '../../packages/hub/server.ts';
import type { Hub } from '../../packages/hub/server.ts';
import { createCluster, addNode, httpJson, repoDir, waitFor } from './support.ts';
import type { Cluster } from './support.ts';

const clusters: Cluster[] = [];
const hubs: Hub[] = [];

afterEach(async () => {
  for (const cluster of clusters.splice(0)) await cluster.stop();
  for (const hub of hubs.splice(0)) {
    try {
      await hub.stop();
    } catch {
      // 已停止
    }
  }
});

test('Hub 重启后客户端 30 秒内自动重连并补推离线事件', async () => {
  const cluster = await createCluster('reconnect');
  clusters.push(cluster);
  // 记下脚手架 Hub 的端口，稍后用同一端口重启
  const port = Number(new URL(cluster.hubUrl).port);
  assert.ok(port > 0);

  const a = await addNode(cluster, '甲');
  const created = await httpJson<{ project: { projectId: string }; invite: string }>(a.url, 'POST', '/api/projects', {
    name: '重连演练',
  });
  const projectId = created.data.project.projectId;

  const nodeB = await addNode(cluster, '乙');
  await httpJson(nodeB.url, 'POST', '/api/join', { invite: created.data.invite, displayName: '李同学' });
  const syncB = nodeB.teamd.state().sync!;
  await waitFor('B 首次连上', 10_000, () => syncB.connection === 'connected');
  const hubUrl = syncB.status().hubUrl;

  // Hub 挂掉
  await cluster.hub.stop();
  await waitFor('B 掉线', 10_000, () => syncB.connection === 'disconnected');

  // 离线期间照常干活
  writeFileAtomic(path.join(repoDir(nodeB), 'code/offline.py'), 'print("offline")\n');
  const submitted = await httpJson<{ status: string }>(nodeB.url, 'POST', `/api/projects/${projectId}/submit`, {
    message: '离线提交',
  });
  assert.equal(submitted.data.status, 'accepted');

  // 同端口重启 Hub
  const restarted = createSilentHub({ port, host: '127.0.0.1' });
  const info = await restarted.start();
  hubs.push(restarted);
  assert.equal(info.url, hubUrl);

  await waitFor('B 自动重连', 30_000, () => syncB.connection === 'connected');
  // 新 Hub 是空的，只会收到 B 离线期间产生、尚未推送的事件：submit.accepted + snapshot.created
  const offlineTypes = () => restarted.eventsOf(projectId).map((event) => event.type);
  try {
    await waitFor('离线事件补推到新 Hub', 30_000, () => {
      const types = offlineTypes();
      return types.includes('submit.accepted') && types.includes('snapshot.created');
    });
  } catch (error) {
    const diagnostic = {
      connection: syncB.connection,
      reconnects: syncB.status().reconnects,
      outbox: nodeB.teamd.store.outboxCount(),
      localEvents: nodeB.teamd.store.eventCount(projectId),
      hubEvents: offlineTypes(),
      hubStats: restarted.stats(),
      lastError: syncB.status().lastError,
    };
    throw new Error(`${(error as Error).message}｜诊断 ${JSON.stringify(diagnostic)}`);
  }
  const types = restarted.eventsOf(projectId).map((event) => event.type);
  assert.equal(types.includes('snapshot.created'), true);
  assert.equal(syncB.status().reconnects > 0, true);
  assert.equal(restarted.stats().blobs > 0, true);
});
