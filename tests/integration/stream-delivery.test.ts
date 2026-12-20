import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCluster, addNode, httpJson } from './support.ts';
import { EV } from '../../packages/protocol/events.ts';

test('工作台 SSE：事件必须作为默认 message 事件送达（不能被命名 event 吞掉）', async () => {
  const cluster = await createCluster('stream');
  try {
    const node = await addNode(cluster, '甲');
    const created = await httpJson<{ project: { projectId: string } }>(node.url, 'POST', '/api/projects', {
      name: 'SSE 测试',
    });
    assert.equal(created.status, 200, JSON.stringify(created.data));

    const controller = new AbortController();
    const response = await fetch(`${node.url}/api/stream`, { signal: controller.signal });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    node.teamd.bus.emit(
      EV.MESSAGE_POSTED,
      { channel: 'human', kind: 'note', text: 'SSE ping', refs: [], mention: [] },
      [],
      { kind: 'human', memberId: node.teamd.config.memberId, agentId: null },
    );

    let text = '';
    const deadline = Date.now() + 8_000;
    while (!text.includes('data: ') && Date.now() < deadline) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('等待 SSE 事件超时')), 2_000)),
      ]);
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    controller.abort();
    await reader.cancel().catch(() => undefined);

    assert.match(text, /data: \{/, '工作台应收到 data: 行');
    assert.doesNotMatch(text, /(^|\n)event:/, '不能带 event: 前缀，否则 EventSource.onmessage 收不到');
    const dataLine = text.split('\n').find((line) => line.startsWith('data: '))!;
    const event = JSON.parse(dataLine.slice('data: '.length)) as { type: string };
    assert.equal(event.type, EV.MESSAGE_POSTED);
  } finally {
    await cluster.stop();
  }
});
