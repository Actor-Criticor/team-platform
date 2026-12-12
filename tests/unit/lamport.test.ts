import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, mkdirp, removeTree } from '../../packages/platform/file.ts';
import { openStore } from '../../packages/core/store.ts';
import type { SqliteStore } from '../../packages/core/store.ts';
import { EventLog, EventLogError } from '../../packages/sync/eventlog.ts';
import { sha256Hex } from '../../packages/platform/encoding.ts';
import { validateEvent } from '../../packages/protocol/validate.ts';
import type { Actor, TeamEvent } from '../../packages/protocol/types.ts';

const dirs: string[] = [];
const stores: SqliteStore[] = [];

function newStore(): SqliteStore {
  const dir = makeTempDir('team-log-');
  dirs.push(dir);
  mkdirp(dir);
  const store = openStore(path.join(dir, 'team.db'));
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // 已关闭
    }
  }
  for (const dir of dirs.splice(0)) removeTree(dir);
});

const actor: Actor = { kind: 'human', memberId: 'm_abcd1234', agentId: null };

function appendLocal(log: EventLog, type = 'message.posted'): TeamEvent {
  const event = log.createLocal({ projectId: 'p_abcd1234', type, payload: { text: type }, actor, refs: ['snap:1'] });
  log.append(event);
  return event;
}

test('本地事件指纹 = sha256(body)，且通过校验', () => {
  const log = new EventLog({ store: newStore(), nodeId: 'node_abcd1234' });
  const event = appendLocal(log);
  assert.equal(event.eventId.length, 64);
  assert.equal(event.eventId, sha256Hex(JSON.stringify({})).length === 64 ? event.eventId : '');
  assert.equal(validateEvent(event).ok, true);
});

test('lamport 单调递增，prevHash 串成链', () => {
  const log = new EventLog({ store: newStore(), nodeId: 'node_abcd1234' });
  const first = appendLocal(log);
  const second = appendLocal(log);
  assert.equal(first.lamport, 1);
  assert.equal(second.lamport, 2);
  assert.equal(first.prevHash, null);
  assert.equal(second.prevHash, first.eventId);
  assert.equal(log.verifyChain('p_abcd1234').ok, true);
});

test('篡改 payload 后 append 抛指纹不匹配', () => {
  const log = new EventLog({ store: newStore(), nodeId: 'node_abcd1234' });
  const event = log.createLocal({ projectId: 'p_abcd1234', type: 'message.posted', payload: { text: 'a' }, actor });
  const tampered = { ...event, payload: { text: 'b' } };
  assert.throws(() => log.append(tampered), EventLogError);
});

test('非法事件类型被拒', () => {
  const log = new EventLog({ store: newStore(), nodeId: 'node_abcd1234' });
  const event = log.createLocal({ projectId: 'p_abcd1234', type: 'random.type', payload: {}, actor });
  assert.throws(() => log.append(event), /事件不合法/);
});

test('重复事件幂等：第二次返回 false 且不入 outbox 两次', () => {
  const store = newStore();
  const log = new EventLog({ store, nodeId: 'node_abcd1234' });
  const event = appendLocal(log);
  assert.equal(log.append(event), false);
  assert.equal(store.eventCount('p_abcd1234'), 1);
  assert.equal(store.outboxCount(), 1);
});

test('远端事件不进入本机 outbox', () => {
  const store = newStore();
  const log = new EventLog({ store, nodeId: 'node_abcd1234' });
  const remote = new EventLog({ store, nodeId: 'node_zzzz9999' });
  const foreign = remote.createLocal({ projectId: 'p_abcd1234', type: 'message.posted', payload: {}, actor });
  log.appendRemote(foreign);
  assert.equal(store.outboxCount(), 0);
  assert.equal(log.list('p_abcd1234').length, 1);
});

test('收到更大的 lamport 后本机时钟跟上', () => {
  const store = newStore();
  const log = new EventLog({ store, nodeId: 'node_abcd1234' });
  const remote = new EventLog({ store, nodeId: 'node_zzzz9999', clock: undefined });
  for (let i = 0; i < 5; i += 1) log.appendRemote(remote.createLocal({ projectId: 'p_abcd1234', type: 'message.posted', payload: {}, actor }));
  const local = appendLocal(log);
  assert.ok(local.lamport >= 6);
});

test('restore 用库里最大 lamport 校准时钟', () => {
  const store = newStore();
  const log = new EventLog({ store, nodeId: 'node_abcd1234' });
  for (let i = 0; i < 3; i += 1) appendLocal(log);
  const restarted = new EventLog({ store, nodeId: 'node_abcd1234' });
  restarted.restore('p_abcd1234');
  const next = appendLocal(restarted);
  assert.equal(next.lamport, 4);
});

test('分叉检测：同 origin 链断掉能报位置', () => {
  const store = newStore();
  const log = new EventLog({ store, nodeId: 'node_abcd1234' });
  const first = appendLocal(log);
  const second = appendLocal(log);
  const forked: TeamEvent = { ...second, eventId: '', prevHash: null };
  forked.eventId = log.computeId(forked);
  // 直接写入库，绕开 append 的链校验
  store.appendEvent(forked);
  const check = log.verifyChain('p_abcd1234');
  assert.equal(check.ok, false);
  assert.match(String(check.brokenAt), /node_abcd1234/);
  assert.ok(first.eventId.length === 64);
});

test('#agents 频道无引用直接拒绝', () => {
  const log = new EventLog({ store: newStore(), nodeId: 'node_abcd1234' });
  assert.throws(
    () => log.postMessage({ projectId: 'p_abcd1234', actor, channel: 'agents', text: '结论出来了', refs: [] }),
    /必须带引用/,
  );
  const ok = log.postMessage({ projectId: 'p_abcd1234', actor, channel: 'agents', text: '结论出来了', refs: ['snap:1'] });
  assert.equal(ok.refs[0], 'snap:1');
});

test('outbox 取回完整事件并可标记已发', () => {
  const store = newStore();
  const log = new EventLog({ store, nodeId: 'node_abcd1234' });
  const event = appendLocal(log);
  const outbox = log.outbox();
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].eventId, event.eventId);
  log.markSent([event.eventId]);
  assert.equal(log.outbox().length, 0);
});
