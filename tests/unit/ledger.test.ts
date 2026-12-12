import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, mkdirp, removeTree } from '../../packages/platform/file.ts';
import { openStore } from '../../packages/core/store.ts';
import type { SqliteStore } from '../../packages/core/store.ts';
import { Ledger, LedgerError, autoCaptureFromMessage } from '../../packages/core/ledger.ts';
import { silentLogger } from '../../packages/core/log.ts';
import type { TeamEvent } from '../../packages/protocol/types.ts';

const dirs: string[] = [];
const stores: SqliteStore[] = [];

function newStore(): SqliteStore {
  const dir = makeTempDir('team-ledger-');
  dirs.push(dir);
  mkdirp(dir);
  const store = openStore(path.join(dir, 'team.db'));
  stores.push(store);
  return store;
}

function newLedger(store: SqliteStore): { ledger: Ledger; events: TeamEvent[] } {
  const events: TeamEvent[] = [];
  const bus = {
    emit(type: string, payload: unknown, refs?: string[]): TeamEvent {
      const event: TeamEvent = {
        eventId: `${type}-${events.length}`.padEnd(64, '0'),
        projectId: 'p_abcd1234',
        lamport: events.length + 1,
        origin: 'node_abcd1234',
        type,
        actor: { kind: 'human', memberId: 'm_abcd1234', agentId: null },
        payload,
        refs: refs ?? [],
        createdAt: Date.now(),
        prevHash: null,
      };
      events.push(event);
      return event;
    },
  };
  return { ledger: new Ledger({ store, bus, log: silentLogger() }), events };
}

test('追加条目并落库、发事件', () => {
  const store = newStore();
  const { ledger, events } = newLedger(store);
  const entry = ledger.append({
    projectId: 'p_abcd1234',
    kind: 'param',
    body: '学习率设为 0.01',
    refs: ['file:code/train.py'],
    author: '张宸',
  });
  assert.equal(entry.kind, 'param');
  assert.equal(ledger.list('p_abcd1234').length, 1);
  assert.equal(events[0].type, 'ledger.appended');
});

test('无引用条目被拒（结论必须可追溯）', () => {
  const { ledger } = newLedger(newStore());
  assert.throws(
    () => ledger.append({ projectId: 'p_abcd1234', kind: 'result', body: '得分 92', refs: [], author: '张宸' }),
    LedgerError,
  );
});

test('未知类型与空内容被拒', () => {
  const { ledger } = newLedger(newStore());
  assert.throws(
    () => ledger.append({ projectId: 'p_abcd1234', kind: 'gossip' as never, body: 'x', refs: ['snap:1'], author: '张宸' }),
    LedgerError,
  );
  assert.throws(
    () => ledger.append({ projectId: 'p_abcd1234', kind: 'result', body: '   ', refs: ['snap:1'], author: '张宸' }),
    LedgerError,
  );
});

test('推翻旧结论：新条目 supersedes 旧条目', () => {
  const store = newStore();
  const { ledger } = newLedger(store);
  const old = ledger.append({ projectId: 'p_abcd1234', kind: 'result', body: '误差 0.05', refs: ['run:r_1'], author: '张宸' });
  const next = ledger.append({
    projectId: 'p_abcd1234',
    kind: 'result',
    body: '误差 0.03',
    refs: ['run:r_2'],
    author: '张宸',
    supersedes: old.entryId,
  });
  assert.equal(next.supersedes, old.entryId);
  assert.deepEqual([...ledger.supersededIds('p_abcd1234')], [old.entryId]);
  assert.equal(ledger.list('p_abcd1234').length, 2);
});

test('supersedes 指向不存在的条目时报错', () => {
  const { ledger } = newLedger(newStore());
  assert.throws(
    () => ledger.append({ projectId: 'p_abcd1234', kind: 'result', body: 'x', refs: ['run:r_1'], author: '张宸', supersedes: 'nope' }),
    /不存在/,
  );
});

test('摘要只给计数', () => {
  const { ledger } = newLedger(newStore());
  ledger.append({ projectId: 'p_abcd1234', kind: 'pending', body: '灵敏度待验证', refs: ['snap:1'], author: '张宸' });
  ledger.append({ projectId: 'p_abcd1234', kind: 'assumption', body: '假设线性增长', refs: ['snap:1'], author: '张宸' });
  const summary = ledger.summary('p_abcd1234');
  assert.equal(summary.total, 2);
  assert.equal(summary.pending, 1);
  assert.equal(summary.byKind.assumption, 1);
  assert.equal(ledger.pendingEntries('p_abcd1234').length, 1);
});

test('自动抽取：有引用才写，重复内容去重（同 id 幂等）', () => {
  const store = newStore();
  const { ledger } = newLedger(store);
  const written = autoCaptureFromMessage(ledger, {
    projectId: 'p_abcd1234',
    author: '张宸',
    text: '学习率设为 0.01',
    refs: ['file:code/train.py'],
  });
  assert.equal(written.length, 1);
  const again = autoCaptureFromMessage(ledger, {
    projectId: 'p_abcd1234',
    author: '张宸',
    text: '学习率设为 0.01',
    refs: ['file:code/train.py'],
  });
  assert.equal(again[0].entryId, written[0].entryId);
  assert.equal(ledger.list('p_abcd1234').length, 1);
});

test('自动抽取：无引用或无可分类内容不写', () => {
  const { ledger } = newLedger(newStore());
  assert.deepEqual(autoCaptureFromMessage(ledger, { projectId: 'p_abcd1234', author: '张宸', text: '学习率设为 0.01', refs: [] }), []);
  assert.deepEqual(autoCaptureFromMessage(ledger, { projectId: 'p_abcd1234', author: '张宸', text: '今天天气不错', refs: ['snap:1'] }), []);
});
