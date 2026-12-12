import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HEARTBEAT_TIMEOUT_MS,
  PresenceTracker,
  connectionLabel,
  describeMembers,
  isOnline,
  isValidPresence,
  presenceLabel,
} from '../../packages/sync/presence.ts';
import type { PresenceRow } from '../../packages/protocol/types.ts';

test('在线窗口判定用心跳 15 秒', () => {
  const now = 1_000_000;
  assert.equal(isOnline(now - 1_000, now), true);
  assert.equal(isOnline(now - HEARTBEAT_TIMEOUT_MS - 1, now), false);
});

test('状态取值与中文标签', () => {
  assert.equal(isValidPresence('busy'), true);
  assert.equal(isValidPresence('sleeping'), false);
  assert.equal(presenceLabel('present'), '在场');
  assert.equal(presenceLabel('away'), '离开');
  assert.match(presenceLabel('busy'), /忙碌/);
  assert.match(connectionLabel('disconnected'), /离线/);
});

test('away 只能本人切换，AI 不能替人离开', () => {
  const tracker = new PresenceTracker({ projectId: 'p_abcd1234', memberId: 'm_abcd1234' });
  assert.throws(() => tracker.setState('away', { byAi: true }), /只能由本人/);
  tracker.setState('away');
  assert.equal(tracker.state, 'away');
});

test('busy 解除需要 AI 认可', () => {
  const tracker = new PresenceTracker({ projectId: 'p_abcd1234', memberId: 'm_abcd1234' });
  tracker.setState('busy', { byAi: true });
  assert.equal(tracker.clearBusy(false), false);
  assert.equal(tracker.state, 'busy');
  assert.equal(tracker.clearBusy(true), true);
  assert.equal(tracker.state, 'present');
  assert.equal(tracker.clearBusy(true), true);
});

test('连接状态影响在线判定与 lastSeen', () => {
  let now = 1_000_000;
  const tracker = new PresenceTracker({ projectId: 'p_abcd1234', memberId: 'm_abcd1234', now: () => now });
  assert.equal(tracker.online(), false);
  tracker.setConnection('connected');
  assert.equal(tracker.online(), true);
  now += HEARTBEAT_TIMEOUT_MS + 1;
  assert.equal(tracker.online(), false);
  tracker.heartbeat();
  assert.equal(tracker.online(), true);
});

test('row 输出完整在场行', () => {
  const tracker = new PresenceTracker({ projectId: 'p_abcd1234', memberId: 'm_abcd1234', now: () => 5 });
  tracker.setConnection('connected');
  const row = tracker.row();
  assert.deepEqual(row, {
    memberId: 'm_abcd1234',
    projectId: 'p_abcd1234',
    state: 'present',
    connection: 'connected',
    lastSeen: 5,
  });
});

test('成员列表标出队长与离线', () => {
  const members = [
    { memberId: 'm_aaaa1111', displayName: '张宸', role: 'leader', joinedAt: 1 },
    { memberId: 'm_bbbb2222', displayName: '李同学', role: 'member', joinedAt: 2 },
    { memberId: 'm_cccc3333', displayName: '王同学', role: 'member', joinedAt: 3 },
  ];
  const presence: PresenceRow[] = [
    { memberId: 'm_aaaa1111', projectId: 'p_abcd1234', state: 'busy', connection: 'connected', lastSeen: 99_000 },
    { memberId: 'm_bbbb2222', projectId: 'p_abcd1234', state: 'present', connection: 'connected', lastSeen: 0 },
  ];
  const text = describeMembers(members, presence, 100_000);
  assert.match(text, /张宸（队长）/);
  assert.match(text, /忙碌/);
  assert.match(text, /李同学.*离线/);
  assert.match(text, /王同学.*离线/);
});
