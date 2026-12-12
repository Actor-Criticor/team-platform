import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LeaseBook, REMIND_BEFORE_MS } from '../../packages/compute/lease.ts';

function book(start = 1_000_000): { book: LeaseBook; advance: (ms: number) => void } {
  let now = start;
  const book = new LeaseBook({ now: () => now });
  return { book, advance: (ms: number) => (now += ms) };
}

test('发放租约：到期时间 = 现在 + 时长', () => {
  const { book: leases } = book(1_000_000);
  const lease = leases.grant({ nodeId: 'node_a', borrower: 'node_b', cpu: 2, memoryMb: 2000, minutes: 30 });
  assert.equal(lease.expiresAt - lease.grantedAt, 30 * 60_000);
  assert.equal(lease.interruptible, false);
  assert.equal(lease.revokedAt, null);
});

test('资源量与时长必须为正', () => {
  const { book: leases } = book();
  assert.throws(() => leases.grant({ nodeId: 'n', borrower: 'b', cpu: 0, memoryMb: 100, minutes: 10 }), /正数/);
  assert.throws(() => leases.grant({ nodeId: 'n', borrower: 'b', cpu: 1, memoryMb: 0, minutes: 10 }), /正数/);
  assert.throws(() => leases.grant({ nodeId: 'n', borrower: 'b', cpu: 1, memoryMb: 100, minutes: 0 }), /正数/);
});

test('本机占用合计随发放与撤销变化', () => {
  const { book: leases } = book();
  const one = leases.grant({ nodeId: 'node_a', borrower: 'b', cpu: 2, memoryMb: 2000, minutes: 10 });
  leases.grant({ nodeId: 'node_a', borrower: 'b', cpu: 3, memoryMb: 3000, minutes: 10 });
  assert.deepEqual(leases.usage('node_a'), { cpu: 5, memoryMb: 5000 });
  leases.revoke(one.leaseId, '本人要用机器了');
  assert.deepEqual(leases.usage('node_a'), { cpu: 3, memoryMb: 3000 });
  assert.equal(leases.get(one.leaseId)?.revokeReason, '本人要用机器了');
});

test('到期前 5 分钟提醒一次，且只提醒一次', () => {
  const { book: leases, advance } = book(0);
  const lease = leases.grant({ nodeId: 'node_a', borrower: 'b', cpu: 1, memoryMb: 1000, minutes: 30 });
  advance(30 * 60_000 - REMIND_BEFORE_MS + 1);
  const first = leases.tick();
  assert.deepEqual(first.reminders.map((item) => item.leaseId), [lease.leaseId]);
  assert.deepEqual(first.expired, []);
  const second = leases.tick();
  assert.deepEqual(second.reminders, []);
});

test('到期只是回到「下次需询问」，不强杀也不自动失效', () => {
  const { book: leases, advance } = book(0);
  const lease = leases.grant({ nodeId: 'node_a', borrower: 'b', cpu: 1, memoryMb: 1000, minutes: 1 });
  advance(60_000);
  const result = leases.tick();
  assert.deepEqual(result.expired.map((item) => item.leaseId), [lease.leaseId]);
  assert.equal(leases.get(lease.leaseId)?.revokedAt, null);
  assert.equal(leases.active('node_a').length, 1);
});

test('延长租约：到期时间后移，撤销后不可延长', () => {
  const { book: leases } = book(0);
  const lease = leases.grant({ nodeId: 'node_a', borrower: 'b', cpu: 1, memoryMb: 1000, minutes: 10 });
  const extended = leases.extend(lease.leaseId, 5);
  assert.equal(extended?.expiresAt, 15 * 60_000);
  leases.revoke(lease.leaseId, '抢占');
  assert.equal(leases.extend(lease.leaseId, 5), null);
  assert.equal(leases.extend('lease_不存在', 5), null);
});

test('预估超期：允许延长就延长到跑完', () => {
  const { book: leases } = book(0);
  const lease = leases.grant({ nodeId: 'node_a', borrower: 'b', cpu: 1, memoryMb: 1000, minutes: 10 });
  const advice = leases.advise(lease.leaseId, 20 * 60_000, true);
  assert.equal(advice.extended, true);
  assert.match(advice.advice, /已延长/);
  assert.ok(leases.get(lease.leaseId)!.expiresAt >= 20 * 60_000);
});

test('预估超期且不允许延长：按可中断性给建议', () => {
  const { book: leases } = book(0);
  const soft = leases.grant({ nodeId: 'node_a', borrower: 'b', cpu: 1, memoryMb: 1000, minutes: 5, interruptible: true });
  const hard = leases.grant({ nodeId: 'node_a', borrower: 'b', cpu: 1, memoryMb: 1000, minutes: 5 });
  assert.match(leases.advise(soft.leaseId, 60 * 60_000, false).advice, /checkpoint/);
  assert.match(leases.advise(hard.leaseId, 60 * 60_000, false).advice, /强杀|等/);
});

test('租期足够时不给多余建议', () => {
  const { book: leases } = book(0);
  const lease = leases.grant({ nodeId: 'node_a', borrower: 'b', cpu: 1, memoryMb: 1000, minutes: 30 });
  assert.deepEqual(leases.advise(lease.leaseId, 60_000, false), { extended: false, advice: '剩余租期足够' });
});
