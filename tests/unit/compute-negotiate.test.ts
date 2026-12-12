import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Negotiator, PARTIAL_RATIO, capacityOf } from '../../packages/compute/negotiate.ts';
import type { ProbeTarget } from '../../packages/compute/negotiate.ts';

function target(nodeId: string, state: ProbeTarget['state']): ProbeTarget {
  return { nodeId, state, hardLimit: { cpu: 8, memoryMb: 16000 } };
}

const request = { cpu: 4, memoryMb: 4000, purpose: '蒙特卡洛仿真' };

test('away 机器直接给满，不打扰人', async () => {
  let asked = 0;
  const negotiator = new Negotiator({ askHuman: async () => { asked += 1; return 'allow'; } });
  const result = await negotiator.negotiate([target('node_a', 'away')], request);
  assert.equal(result.ok, true);
  assert.equal(result.granted.cpu, 4);
  assert.equal(asked, 0);
});

test('串行询问：遇到直接同意就停，不再问后面的人', async () => {
  const asked: string[] = [];
  const negotiator = new Negotiator({
    askHuman: async (t) => {
      asked.push(t.nodeId);
      return t.nodeId === 'node_a' ? 'allow' : 'deny';
    },
  });
  const result = await negotiator.negotiate([target('node_a', 'present'), target('node_b', 'present')], request);
  assert.equal(result.ok, true);
  assert.deepEqual(asked, ['node_a']);
  assert.equal(result.chosen?.nodeId, 'node_a');
});

test('前一台拒绝后继续问下一台', async () => {
  const asked: string[] = [];
  const negotiator = new Negotiator({
    askHuman: async (t) => {
      asked.push(t.nodeId);
      return t.nodeId === 'node_b' ? 'allow' : 'deny';
    },
  });
  const result = await negotiator.negotiate([target('node_a', 'present'), target('node_b', 'present')], request);
  assert.deepEqual(asked, ['node_a', 'node_b']);
  assert.equal(result.chosen?.nodeId, 'node_b');
});

test('busy 机器直接拒绝，不发起询问', async () => {
  let asked = 0;
  const negotiator = new Negotiator({ askHuman: async () => { asked += 1; return 'allow'; } });
  const result = await negotiator.negotiate([target('node_busy', 'busy')], request);
  assert.equal(result.ok, false);
  assert.equal(asked, 0);
  assert.match(result.reason, /拒绝或忙碌/);
});

test('超时按可借一半处理，够 50% 就成立', async () => {
  const negotiator = new Negotiator({
    timeoutMs: 30,
    askHuman: () => new Promise(() => undefined),
  });
  const result = await negotiator.negotiate([target('node_slow', 'present')], request);
  assert.equal(result.records[0].answer, 'timeout');
  assert.equal(result.ok, true);
  assert.equal(result.granted.cpu, 4);
});

test('部分可借：正好 50% 可成立，低于 50% 本轮放弃', async () => {
  const negotiator = new Negotiator({ askHuman: async () => 'partial' });
  const big = { cpu: 8, memoryMb: 16000, purpose: '大任务' };
  const half = await negotiator.negotiate([{ nodeId: 'node_half', state: 'present', hardLimit: { cpu: 8, memoryMb: 16000 } }], big);
  assert.equal(half.ok, true);
  const thiny = await negotiator.negotiate([{ nodeId: 'node_tiny', state: 'present', hardLimit: { cpu: 2, memoryMb: 2000 } }], big);
  assert.equal(thiny.ok, false);
  assert.match(thiny.reason, /不足 50%/);
});

test('多台 partial 时取可借最多的一台', async () => {
  const negotiator = new Negotiator({ askHuman: async () => 'partial' });
  const result = await negotiator.negotiate(
    [
      { nodeId: 'node_small', state: 'present', hardLimit: { cpu: 4, memoryMb: 8000 } },
      { nodeId: 'node_big', state: 'present', hardLimit: { cpu: 8, memoryMb: 16000 } },
    ],
    request,
  );
  assert.equal(result.chosen?.nodeId, 'node_big');
  assert.equal(result.granted.cpu, 4);
});

test('capacityOf 四种答复的资源量', () => {
  const t = target('node_x', 'present');
  assert.deepEqual(capacityOf(t, 'allow'), { cpu: 8, memoryMb: 16000 });
  assert.deepEqual(capacityOf(t, 'partial'), { cpu: Math.floor(8 * PARTIAL_RATIO), memoryMb: Math.floor(16000 * PARTIAL_RATIO) });
  assert.deepEqual(capacityOf(t, 'timeout'), { cpu: 4, memoryMb: 8000 });
  assert.deepEqual(capacityOf(t, 'deny'), { cpu: 0, memoryMb: 0 });
});

test('默认 askHuman 是 deny：没人应答就不会擅自动用别人机器', async () => {
  const negotiator = new Negotiator({ timeoutMs: 10 });
  const result = await negotiator.negotiate([target('node_a', 'present')], request);
  assert.equal(result.ok, false);
});
