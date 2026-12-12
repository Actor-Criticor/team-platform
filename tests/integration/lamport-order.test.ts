import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, mkdirp, removeTree } from '../../packages/platform/file.ts';
import { openStore } from '../../packages/core/store.ts';
import type { SqliteStore } from '../../packages/core/store.ts';
import { EventLog } from '../../packages/sync/eventlog.ts';
import { silentLogger } from '../../packages/core/log.ts';
import { createSilentHub } from '../../packages/hub/server.ts';
import type { Actor } from '../../packages/protocol/types.ts';

const actor: Actor = { kind: 'human', memberId: 'm_abcd1234', agentId: null };

test('三节点乱序注入：三边排序结果完全一致（lamport, origin）', async () => {
  const root = makeTempDir('team-order-');
  const hub = createSilentHub({ port: 0, host: '127.0.0.1' });
  await hub.start();
  const stores: SqliteStore[] = [];
  const dirs: string[] = [];
  try {
    const nodes = ['node_aaaa11', 'node_bbbb22', 'node_cccc33'];
    const logs = nodes.map((nodeId) => {
      const dir = path.join(root, nodeId);
      mkdirp(dir);
      dirs.push(dir);
      const store = openStore(path.join(dir, 'team.db'));
      stores.push(store);
      return new EventLog({ store, nodeId, log: silentLogger() });
    });

    // 三个节点各自离线产生 3 条事件，lamport 互有重叠
    const produced = logs.flatMap((log, index) =>
      [1, 2, 3].map((step) =>
        log.createLocal({
          projectId: 'p_abcd1234',
          type: 'message.posted',
          payload: { text: `node${index}-${step}` },
          actor,
          refs: ['snap:1'],
        }),
      ),
    );

    // 乱序投给 Hub（模拟网络到达顺序随机）
    const shuffled = [...produced].sort(() => (Math.random() < 0.5 ? -1 : 1));
    const relayed = hub.relay(shuffled);
    assert.equal(relayed.accepted, 9);

    // 每个节点都从 Hub 拉全量，再与本地已有的合并
    const orders: string[][] = [];
    for (const store of stores) {
      const all = hub.eventsOf('p_abcd1234', 0, 1000);
      assert.equal(all.length, 9);
      for (const event of all) store.appendEvent(event);
      orders.push(store.latestEvents('p_abcd1234', 1000).map((event) => event.eventId));
    }

    assert.deepEqual(orders[1], orders[0]);
    assert.deepEqual(orders[2], orders[0]);

    // 顺序必须是 (lamport, origin) 字典序
    const sorted = hub
      .eventsOf('p_abcd1234', 0, 1000)
      .map((event) => event.eventId);
    const expected = hub
      .eventsOf('p_abcd1234', 0, 1000)
      .slice()
      .sort((left, right) => left.lamport - right.lamport || (left.origin < right.origin ? -1 : left.origin > right.origin ? 1 : 0))
      .map((event) => event.eventId);
    assert.deepEqual(sorted, expected);
  } finally {
    for (const store of stores) {
      try {
        store.close();
      } catch {
        // 已关闭
      }
    }
    await hub.stop();
    removeTree(root);
  }
});

test('重复事件不会改变最终顺序（幂等）', async () => {
  const root = makeTempDir('team-order2-');
  const dir = path.join(root, 'node');
  mkdirp(dir);
  const store = openStore(path.join(dir, 'team.db'));
  const log = new EventLog({ store, nodeId: 'node_dddd44', log: silentLogger() });
  try {
    const first = log.createLocal({ projectId: 'p_abcd1234', type: 'message.posted', payload: {}, actor, refs: ['snap:1'] });
    log.append(first);
    const before = store.latestEvents('p_abcd1234', 10).map((event) => event.eventId);
    log.append(first);
    log.appendRemote(first);
    const after = store.latestEvents('p_abcd1234', 10).map((event) => event.eventId);
    assert.deepEqual(after, before);
  } finally {
    store.close();
    removeTree(root);
  }
});
