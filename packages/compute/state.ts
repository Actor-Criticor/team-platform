/**
 * 算力三状态机（在场状态，与连接状态无关）。
 * away 只能本人切；busy 可由 AI 自动开，但解除必须 AI 认可。
 */
import type { PresenceState } from '../protocol/types.ts';

export type StateActor = 'human' | 'ai';

export type StateChange = {
  from: PresenceState;
  to: PresenceState;
  by: StateActor;
  at: number;
  reason: string;
};

export class ComputeStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ComputeStateError';
  }
}

export class ComputeStateMachine {
  private value: PresenceState;
  private history: StateChange[] = [];

  constructor(initial: PresenceState = 'present') {
    this.value = initial;
  }

  get state(): PresenceState {
    return this.value;
  }

  /** 人手动切换；AI 也能开 busy，但不能替人切 away，也不能解除 busy。 */
  setState(next: PresenceState, by: StateActor, reason = ''): StateChange {
    if (next === this.value) {
      return { from: this.value, to: next, by, at: Date.now(), reason: 'no-op' };
    }
    if (next === 'away' && by === 'ai') {
      throw new ComputeStateError('away 只能由本人手动切换');
    }
    if (this.value === 'busy' && by === 'ai') {
      throw new ComputeStateError('busy 的解除必须由本人确认（或 AI 检测后获得认可）');
    }
    const change: StateChange = { from: this.value, to: next, by, at: Date.now(), reason };
    this.value = next;
    this.history.push(change);
    if (this.history.length > 100) this.history.shift();
    return change;
  }

  /** 解除 busy：需要 AI 认可（确认没有残留进程）。 */
  clearBusy(aiApproved: boolean, reason = ''): boolean {
    if (this.value !== 'busy') return true;
    if (!aiApproved) return false;
    this.value = 'present';
    this.history.push({
      from: 'busy',
      to: 'present',
      by: 'ai',
      at: Date.now(),
      reason: reason || 'AI 已确认无残留任务',
    });
    return true;
  }

  /** 被询问时怎么答：away 直接允许、present 必须问人、busy 直接拒。 */
  probeDecision(): 'allow' | 'ask' | 'deny' {
    if (this.value === 'away') return 'allow';
    if (this.value === 'busy') return 'deny';
    return 'ask';
  }

  snapshot(): { state: PresenceState; history: StateChange[]; decision: 'allow' | 'ask' | 'deny' } {
    return { state: this.value, history: [...this.history], decision: this.probeDecision() };
  }
}

/** 硬上限：人设定，算法只能在其内分配。 */
export type ComputeLimits = {
  maxCpuPercent: number;
  maxMemoryPercent: number;
  defaultLeaseMinutes: number;
};

export const DEFAULT_LIMITS: ComputeLimits = {
  maxCpuPercent: 80,
  maxMemoryPercent: 70,
  defaultLeaseMinutes: 30,
};

/**
 * 唯一硬护栏：不把机器跑崩。不考虑耗电、不做自动回落。
 * 返回 null 表示可以接，返回字符串表示拒绝原因。
 */
export function guardResources(input: {
  cpuPercent: number;
  memoryPercent: number;
  diskFreeBytes: number;
  limits: ComputeLimits;
}): string | null {
  if (input.cpuPercent > input.limits.maxCpuPercent) {
    return `CPU 占用 ${input.cpuPercent}% 超过上限 ${input.limits.maxCpuPercent}%`;
  }
  if (input.memoryPercent > input.limits.maxMemoryPercent) {
    return `内存占用 ${input.memoryPercent}% 超过上限 ${input.limits.maxMemoryPercent}%`;
  }
  if (input.diskFreeBytes < 512 * 1024 * 1024) return '磁盘剩余不足 512MB，拒绝接单';
  return null;
}
