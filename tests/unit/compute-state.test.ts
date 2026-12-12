import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ComputeStateError,
  ComputeStateMachine,
  DEFAULT_LIMITS,
  guardResources,
} from '../../packages/compute/state.ts';

test('默认在场状态是 present，被问时需要问人', () => {
  const machine = new ComputeStateMachine();
  assert.equal(machine.state, 'present');
  assert.equal(machine.probeDecision(), 'ask');
});

test('away 直接允许借用（人不在，机器空着）', () => {
  const machine = new ComputeStateMachine('away');
  assert.equal(machine.probeDecision(), 'allow');
});

test('busy 直接拒绝，不打扰人', () => {
  const machine = new ComputeStateMachine('busy');
  assert.equal(machine.probeDecision(), 'deny');
});

test('AI 不能替人切 away', () => {
  const machine = new ComputeStateMachine();
  assert.throws(() => machine.setState('away', 'ai'), ComputeStateError);
  const change = machine.setState('away', 'human', '去吃饭');
  assert.equal(change.to, 'away');
  assert.equal(machine.state, 'away');
});

test('busy 可由 AI 自动开启，但解除必须 AI 认可', () => {
  const machine = new ComputeStateMachine();
  machine.setState('busy', 'ai', '有长任务在跑');
  assert.throws(() => machine.setState('present', 'ai'), /必须由本人确认/);
  assert.equal(machine.clearBusy(false), false);
  assert.equal(machine.state, 'busy');
  assert.equal(machine.clearBusy(true), true);
  assert.equal(machine.state, 'present');
});

test('重复设置同一状态记 no-op 且不改历史', () => {
  const machine = new ComputeStateMachine('away');
  const change = machine.setState('away', 'human');
  assert.equal(change.reason, 'no-op');
  assert.equal(machine.snapshot().history.length, 0);
});

test('快照带上决策与历史（只读副本）', () => {
  const machine = new ComputeStateMachine();
  machine.setState('away', 'human', '离开');
  const snap = machine.snapshot();
  assert.equal(snap.decision, 'allow');
  assert.equal(snap.history.length, 1);
  snap.history.push({ from: 'away', to: 'present', by: 'human', at: 0, reason: '篡改' });
  assert.equal(machine.snapshot().history.length, 1);
});

test('硬护栏：CPU/内存/磁盘三条线', () => {
  assert.equal(guardResources({ cpuPercent: 20, memoryPercent: 20, diskFreeBytes: 10 * 1024 * 1024 * 1024, limits: DEFAULT_LIMITS }), null);
  assert.match(
    String(guardResources({ cpuPercent: 95, memoryPercent: 20, diskFreeBytes: 10 * 1024 * 1024 * 1024, limits: DEFAULT_LIMITS })),
    /CPU 占用 95%/,
  );
  assert.match(
    String(guardResources({ cpuPercent: 20, memoryPercent: 90, diskFreeBytes: 10 * 1024 * 1024 * 1024, limits: DEFAULT_LIMITS })),
    /内存/,
  );
  assert.match(
    String(guardResources({ cpuPercent: 20, memoryPercent: 20, diskFreeBytes: 100, limits: DEFAULT_LIMITS })),
    /磁盘/,
  );
});

test('上限默认 80% CPU / 70% 内存 / 30 分钟', () => {
  assert.deepEqual(DEFAULT_LIMITS, { maxCpuPercent: 80, maxMemoryPercent: 70, defaultLeaseMinutes: 30 });
});
