import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex, canonicalJson } from '../../packages/platform/encoding.ts';
import { eventBodyOf, validateActor, validateEvent, validateLedgerRefs, validateRefs } from '../../packages/protocol/validate.ts';
import type { TeamEvent } from '../../packages/protocol/types.ts';

function makeEvent(overrides: Partial<TeamEvent> = {}): TeamEvent {
  const draft: Omit<TeamEvent, 'eventId'> = {
    projectId: 'p_abcd1234',
    lamport: 1,
    origin: 'node_abcd1234',
    type: 'submit.accepted',
    actor: { kind: 'human', memberId: 'm_abcd1234', agentId: null },
    payload: { snapshotId: 'x' },
    refs: ['snap:x'],
    createdAt: 1765432100000,
    prevHash: null,
  };
  const merged = { ...draft, ...overrides } as Omit<TeamEvent, 'eventId'>;
  return { eventId: sha256Hex(canonicalJson(eventBodyOf(merged as TeamEvent))), ...merged };
}

test('合法事件通过校验', () => {
  assert.equal(validateEvent(makeEvent()).ok, true);
});

test('eventId 非 64 位十六进制被拒', () => {
  const event = { ...makeEvent(), eventId: 'abc' };
  const result = validateEvent(event);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.errors.join('；'), /eventId/);
});

test('未知事件类型被拒', () => {
  const result = validateEvent(makeEvent({ type: 'wechat.message' }));
  assert.equal(result.ok, false);
});

test('presence.changed 是软状态，不得进永久日志', () => {
  const result = validateEvent(makeEvent({ type: 'presence.changed' }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.errors.join('；'), /软状态/);
});

test('compute.* 事件允许（核心只存不解释）', () => {
  assert.equal(validateEvent(makeEvent({ type: 'compute.lease.granted' })).ok, true);
});

test('lamport 必须是 >=1 的整数', () => {
  assert.equal(validateEvent(makeEvent({ lamport: 0 })).ok, false);
  assert.equal(validateEvent(makeEvent({ lamport: 1.5 })).ok, false);
});

test('actor 形状：system 无成员、agent 必须有 agentId', () => {
  assert.equal(validateActor({ kind: 'system', memberId: null, agentId: null }), true);
  assert.equal(validateActor({ kind: 'system', memberId: 'm_abcd1234', agentId: null }), false);
  assert.equal(validateActor({ kind: 'agent', memberId: 'm_abcd1234', agentId: 'a_abcd1234' }), true);
  assert.equal(validateActor({ kind: 'agent', memberId: 'm_abcd1234', agentId: null }), false);
  assert.equal(validateActor({ kind: 'human', memberId: 'm_abcd1234', agentId: null }), true);
});

test('引用必须带前缀', () => {
  assert.equal(validateRefs(['snap:abc', 'file:code/a.py', 'run:r_1']), true);
  assert.equal(validateRefs(['code/a.py']), false);
});

test('台账无引用直接拒绝', () => {
  assert.equal(validateLedgerRefs([]).ok, false);
  assert.equal(validateLedgerRefs(['snap:abc']).ok, true);
  assert.equal(validateLedgerRefs(['weird']).ok, false);
});
