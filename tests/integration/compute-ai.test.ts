import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCluster, addNode, httpJson, waitFor } from './support.ts';

test('算力征集：队友的 inbox 能看到待处理请求，AI 通道可以同意并建立租约', async () => {
  const cluster = await createCluster('compute-ai');
  try {
    const a = await addNode(cluster, '甲', { computeEnabled: true });
    const b = await addNode(cluster, '乙', { computeEnabled: true });

    const created = await httpJson<{ project: { projectId: string }; invite: string }>(a.url, 'POST', '/api/projects', {
      name: '算力 AI 通道',
      displayName: '甲',
    });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    const projectId = created.data.project.projectId;
    const joined = await httpJson(b.url, 'POST', '/api/join', {
      invite: created.data.invite,
      displayName: '乙',
    });
    assert.equal(joined.status, 200, JSON.stringify(joined.data));
    await waitFor('乙看到两人', 15_000, () => b.teamd.store.listMembers(projectId).length === 2);

    // 甲的 AI 发起征集（广播）
    const requested = await httpJson<{ ok: boolean; request: { requestId: string } }>(
      a.url,
      'POST',
      '/api/agent',
      { action: 'compute_request', cpu: 2, memoryMb: 512, purpose: '跑蒙特卡洛' },
    );
    assert.equal(requested.status, 200, JSON.stringify(requested.data));
    assert.equal(requested.data.ok, true);
    const requestId = requested.data.request.requestId;

    // 乙的 AI 通过 team_inbox 就能看到 pending 的算力征集（不再只有工作台卡片）
    await waitFor('乙的 inbox 出现算力征集', 15_000, async () => {
      const inbox = await httpJson<{ compute: { pending: number; requests: Array<{ requestId: string }> } }>(
        b.url,
        'GET',
        '/api/inbox',
      );
      return inbox.status === 200 && inbox.data.compute.pending === 1 && inbox.data.compute.requests[0]?.requestId === requestId;
    });

    const inboxB = await httpJson<{ compute: { pending: number; requests: Array<{ requestId: string; fromName: string; cpu: number; memoryMb: number; purpose: string }> } }>(
      b.url,
      'GET',
      '/api/inbox',
    );
    const request = inboxB.data.compute.requests[0]!;
    assert.equal(request.fromName, '甲');
    assert.equal(request.cpu, 2);
    assert.equal(request.memoryMb, 512);
    assert.equal(request.purpose, '跑蒙特卡洛');

    // 乙的 AI 走固定动作通道同意（实际使用时应先得到主人确认）
    const decided = await httpJson<{ ok: boolean; accepted: boolean; lease: { minutes: number } | null }>(
      b.url,
      'POST',
      '/api/agent',
      { action: 'compute_decide', requestId, accept: true, minutes: 15 },
    );
    assert.equal(decided.status, 200, JSON.stringify(decided.data));
    assert.equal(decided.data.ok, true);
    assert.equal(decided.data.accepted, true);
    assert.equal(decided.data.lease?.minutes, 15);

    // 甲侧看到征集已被接受
    await waitFor('甲看到征集已接受', 15_000, async () => {
      const center = await httpJson<{ compute: { myRequests: Array<{ requestId: string; status: string }> } }>(
        a.url,
        'GET',
        '/api/center',
      );
      return center.data.compute.myRequests.some((item) => item.requestId === requestId && item.status === 'accepted');
    });

    // 乙侧 inbox 不再挂着这条征集
    await waitFor('乙的 inbox 清掉已处理征集', 10_000, async () => {
      const inbox = await httpJson<{ compute: { pending: number } }>(b.url, 'GET', '/api/inbox');
      return inbox.data.compute.pending === 0;
    });
  } finally {
    await cluster.stop();
  }
});
