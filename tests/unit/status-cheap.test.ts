/**
 * `/api/status` 必须便宜。
 *
 * 事故形态：`SubmitService.listChanges()` 里调了 `tracker.refresh()`（全量扫盘 + 逐文件哈希
 * + CAS 入库 + 大量数据库写入），而 `/api/status` 每次请求都会调它。面板和工作台每几秒
 * 轮询一次状态，于是变成「轮询 → 全量扫描 → 更慢 → 请求堆积」，teamd 单核 100%、HTTP 超时。
 *
 * 这里用假的 tracker / cas 数调用次数，把"状态读取不许触发重扫、不许重复读 CAS"钉死。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SubmitService } from '../../packages/core/submit.ts';

/** 假 tracker：记录 refresh 次数，返回准备好的变更。 */
function makeTracker(changes: unknown[]) {
  const state = { refreshCalls: 0 };
  const tracker = {
    refresh() {
      state.refreshCalls += 1;
      return changes;
    },
    baseManifest() {
      return null;
    },
    changes() {
      return changes;
    },
  };
  return { tracker, state };
}

/** 假 CAS：记录 get 次数。 */
function makeCas(texts: Record<string, string>) {
  const state = { getCalls: 0, hasCalls: 0 };
  const cas = {
    get(hash: string) {
      state.getCalls += 1;
      const text = texts[hash];
      if (text === undefined) throw new Error('missing');
      return Buffer.from(text, 'utf8');
    },
    has() {
      state.hasCalls += 1;
      return true;
    },
  };
  return { cas, state };
}

function makeService(changes: unknown[], texts: Record<string, string> = {}) {
  const { tracker, state: trackerState } = makeTracker(changes);
  const { cas, state: casState } = makeCas(texts);
  const service = new SubmitService({
    store: {
      latestSnapshot: () => null,
      listSubmissions: () => [],
      getMeta: () => null,
      getWorkstate: () => [],
    } as never,
    cas: cas as never,
    bus: { emit: () => ({}), on: () => () => {}, listeners: () => 0 } as never,
    tracker: tracker as never,
    projectId: 'p_test',
    memberId: 'm_test',
    displayName: '测试',
  });
  return { service, trackerState, casState };
}

const CHANGES = [
  { path: 'a.txt', hash: 'h_a', size: 3, baseHash: null, baseSize: null, status: 'added', changedAt: 1 },
  { path: 'b.txt', hash: 'h_b', size: 3, baseHash: null, baseSize: null, status: 'added', changedAt: 1 },
];

test('listChanges 不触发工作副本重扫', () => {
  const { service, trackerState } = makeService(CHANGES, { h_a: 'aaa', h_b: 'bbb' });
  service.listChanges();
  service.listChanges();
  service.listChanges();
  assert.equal(trackerState.refreshCalls, 0, '读状态不许调用 tracker.refresh()');
});

test('listChanges 的 diff 统计有记忆：重复调用不再读 CAS', () => {
  const { service, casState } = makeService(CHANGES, { h_a: 'aaa', h_b: 'bbb' });
  const first = service.listChanges();
  const afterFirst = casState.getCalls;
  const second = service.listChanges();
  assert.deepEqual(second, first, '两次结果必须一致');
  assert.equal(casState.getCalls, afterFirst, '第二次不应再读 CAS');
  assert.ok(afterFirst <= 2, `两条变更最多读 2 次 CAS，实际 ${afterFirst}`);
});

test('listChanges 返回增删行统计（给工作台用）', () => {
  const { service } = makeService(CHANGES, { h_a: 'aaa\nbbb\n', h_b: '' });
  const rows = service.listChanges();
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(typeof row.add, 'number');
    assert.equal(typeof row.del, 'number');
    assert.equal(row.status, 'added');
  }
});

test('CAS 里没有内容时 diff 退化为 0，不抛错', () => {
  const { service } = makeService(CHANGES, {});
  const rows = service.listChanges();
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.add, 0);
  assert.equal(rows[0]!.del, 0);
});

test('preview 也不触发重扫', () => {
  const { service, trackerState } = makeService(CHANGES, { h_a: 'aaa' });
  service.preview('a.txt');
  assert.equal(trackerState.refreshCalls, 0, '预览是只读操作，不该重扫整个工作副本');
});
