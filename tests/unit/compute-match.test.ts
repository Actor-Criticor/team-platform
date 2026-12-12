import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MIN_ACCEPT_RATIO, allocateOne, groupByNode, matchGreedy } from '../../packages/compute/match.ts';
import type { Offer } from '../../packages/compute/match.ts';

const offers: Offer[] = [
  { nodeId: 'node_home01', cpu: 8, memoryMb: 16000 },
  { nodeId: 'node_home02', cpu: 4, memoryMb: 8000 },
];

test('单机能吃下就单机，不拆分', () => {
  const result = allocateOne({ jobId: 'j1', cpu: 4, memoryMb: 4000 }, offers);
  assert.equal(result.ratio, 1);
  assert.equal(result.allocations.length, 1);
  assert.equal(result.allocations[0].nodeId, 'node_home01');
});

test('单机不够则拼多台，比例按总量算', () => {
  const result = allocateOne({ jobId: 'j1', cpu: 10, memoryMb: 12000 }, offers);
  assert.equal(result.ratio, 1.2);
  assert.equal(result.allocations.length, 2);
  const sum = result.allocations.reduce((acc, item) => acc + item.cpu, 0);
  assert.equal(sum, 10);
});

test('低于 50% 直接判失败，不分片', () => {
  const result = allocateOne({ jobId: 'j1', cpu: 100, memoryMb: 200000 }, offers);
  assert.equal(result.allocations.length, 0);
  assert.ok(result.ratio < MIN_ACCEPT_RATIO);
  assert.match(result.reason, /50%/);
});

test('多任务贪心：大任务先分，分不到的进 unmet', () => {
  const result = matchGreedy(
    [
      { jobId: 'small', cpu: 2, memoryMb: 2000 },
      { jobId: 'big', cpu: 6, memoryMb: 6000 },
      { jobId: 'huge', cpu: 40, memoryMb: 60000 },
    ],
    offers,
  );
  assert.equal(result.allocations.some((item) => item.jobId === 'big'), true);
  assert.deepEqual(result.unmet.map((item) => item.jobId), ['huge']);
  assert.ok(result.ratio > 0 && result.ratio < 1);
  assert.equal(result.ok, false);
  assert.match(result.reason, /低于 50%/);
});

test('资源被扣减后不会重复借给下一个任务', () => {
  const result = matchGreedy(
    [
      { jobId: 'a', cpu: 8, memoryMb: 16000 },
      { jobId: 'b', cpu: 8, memoryMb: 16000 },
    ],
    offers,
  );
  const forA = result.allocations.filter((item) => item.jobId === 'a');
  const forB = result.allocations.filter((item) => item.jobId === 'b');
  assert.equal(forA.length, 1);
  assert.equal(forA[0].nodeId, 'node_home01');
  // b 只能拿到 home02 剩下的 4 核，正好 50%，不再向 home01 重复借
  assert.deepEqual(forB.map((item) => item.nodeId), ['node_home02']);
  assert.equal(forB[0].cpu, 4);
  assert.deepEqual(result.unmet, []);
  assert.equal(result.ok, true);
});

test('完全没有机器时全部 unmet，ok=false', () => {
  const result = matchGreedy([{ jobId: 'a', cpu: 1, memoryMb: 1 }], []);
  assert.equal(result.ok, false);
  assert.deepEqual(result.unmet.length, 1);
});

test('groupByNode 汇总每台被借走的量', () => {
  const map = groupByNode([
    { jobId: 'a', nodeId: 'n1', cpu: 2, memoryMb: 2000 },
    { jobId: 'b', nodeId: 'n1', cpu: 1, memoryMb: 1000 },
    { jobId: 'c', nodeId: 'n2', cpu: 4, memoryMb: 4000 },
  ]);
  assert.deepEqual(map.get('n1'), { cpu: 3, memoryMb: 3000 });
  assert.deepEqual(map.get('n2'), { cpu: 4, memoryMb: 4000 });
});
