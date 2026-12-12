import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareLamport, LamportClock, sortByLamport } from '../../packages/platform/clock.ts';

test('tick 单调自增', () => {
  const clock = new LamportClock('node_a1b2c3', 0);
  assert.equal(clock.tick(), 1);
  assert.equal(clock.tick(), 2);
  assert.equal(clock.peek(), 2);
});

test('observe 取 max + 1', () => {
  const clock = new LamportClock('node_a1b2c3', 5);
  assert.equal(clock.observe(5), 6);
  assert.equal(clock.observe(2), 7);
  assert.equal(clock.observe(100), 101);
});

test('排序键是 (lamport, origin) 字典序', () => {
  const a = { lamport: 2, origin: 'node_bbbb' };
  const b = { lamport: 2, origin: 'node_aaaa' };
  assert.ok(compareLamport(a, b) > 0);
  assert.ok(compareLamport(b, a) < 0);
  assert.equal(compareLamport({ lamport: 1, origin: 'node_zzzz' }, { lamport: 2, origin: 'node_aaaa' }), -1);
});

test('相同 lamport+origin 用 eventId 兜底，保证全序', () => {
  const a = { lamport: 3, origin: 'node_aaaa', eventId: 'aa' };
  const b = { lamport: 3, origin: 'node_aaaa', eventId: 'bb' };
  assert.ok(compareLamport(a, b) < 0);
  assert.equal(compareLamport(a, a), 0);
});

test('sortByLamport 不修改入参', () => {
  const input = [
    { lamport: 2, origin: 'node_b' },
    { lamport: 1, origin: 'node_c' },
  ];
  const sorted = sortByLamport(input);
  assert.deepEqual(sorted.map((item) => item.lamport), [1, 2]);
  assert.deepEqual(input.map((item) => item.lamport), [2, 1]);
});
