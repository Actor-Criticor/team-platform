/**
 * 询问协议：串行询问各成员机器，绝不并行、绝不先到先得。
 * 超时 1 分钟 → 标记「可借一部分」（≤硬上限 1/2），继续问下一个。
 * 若无人直接同意，用「可借一部分」里最大的。
 */
import { createLogger, silentLogger } from '../core/log.ts';
import type { Logger } from '../protocol/contracts.ts';
import type { PresenceState } from '../protocol/types.ts';

export type ProbeTarget = {
  nodeId: string;
  memberId: string;
  displayName?: string;
  state: PresenceState;
  /** 人设定的硬上限 */
  hardLimit: { cpu: number; memoryMb: number };
  /** 默认租期（分钟） */
  leaseMinutes?: number;
  interruptible?: boolean;
};

export type ProbeAnswer = 'allow' | 'partial' | 'deny' | 'timeout';

export type ProbeRequest = { cpu: number; memoryMb: number; purpose: string };

export type ProbeRecord = {
  nodeId: string;
  answer: ProbeAnswer;
  cpu: number;
  memoryMb: number;
  waitedMs: number;
};

export type NegotiationResult = {
  ok: boolean;
  granted: { cpu: number; memoryMb: number };
  records: ProbeRecord[];
  chosen: ProbeTarget | null;
  reason: string;
};

export type NegotiationOptions = {
  /** 询问超时，默认 60 秒（测试可调小） */
  timeoutMs?: number;
  log?: Logger;
  /** 如何问人：present 时才调用；返回 allow/partial/deny */
  askHuman?: (target: ProbeTarget, request: ProbeRequest) => Promise<Exclude<ProbeAnswer, 'timeout'>>;
  now?: () => number;
};

export const PARTIAL_RATIO = 0.5;

/** 单台机器在这轮里能给多少：away 全给，present 待人回复，busy 不给。 */
export function capacityOf(target: ProbeTarget, answer: ProbeAnswer): { cpu: number; memoryMb: number } {
  if (answer === 'deny') return { cpu: 0, memoryMb: 0 };
  if (answer === 'allow') return { cpu: target.hardLimit.cpu, memoryMb: target.hardLimit.memoryMb };
  if (answer === 'partial' || answer === 'timeout') {
    return {
      cpu: Math.floor(target.hardLimit.cpu * PARTIAL_RATIO),
      memoryMb: Math.floor(target.hardLimit.memoryMb * PARTIAL_RATIO),
    };
  }
  return { cpu: 0, memoryMb: 0 };
}

export class Negotiator {
  private options: Required<Omit<NegotiationOptions, 'log'>> & { log: Logger };

  constructor(options: NegotiationOptions = {}) {
    this.options = {
      timeoutMs: options.timeoutMs ?? 60_000,
      askHuman: options.askHuman ?? (async () => 'deny'),
      now: options.now ?? Date.now,
      log: options.log ?? silentLogger(),
    };
  }

  /** 串行协商：一旦有人直接同意就停止询问。 */
  async negotiate(targets: ProbeTarget[], request: ProbeRequest): Promise<NegotiationResult> {
    const records: ProbeRecord[] = [];
    const partials: { target: ProbeTarget; record: ProbeRecord }[] = [];
    let direct: { target: ProbeTarget; record: ProbeRecord } | null = null;

    for (const target of targets) {
      const startedAt = this.options.now();
      const decision = target.state === 'away' ? 'allow' : target.state === 'busy' ? 'deny' : 'ask';
      let answer: ProbeAnswer;
      if (decision === 'allow') answer = 'allow';
      else if (decision === 'deny') answer = 'deny';
      else {
        answer = await this.askWithTimeout(target, request);
      }
      const capacity = capacityOf(target, answer);
      const record: ProbeRecord = {
        nodeId: target.nodeId,
        answer,
        cpu: capacity.cpu,
        memoryMb: capacity.memoryMb,
        waitedMs: this.options.now() - startedAt,
      };
      records.push(record);
      this.options.log.info('询问结果', { nodeId: target.nodeId, answer, ...capacity });

      if (answer === 'allow') {
        direct = { target, record };
        break;
      }
      if (answer === 'partial' || answer === 'timeout') partials.push({ target, record });
    }

    if (direct !== null) {
      return {
        ok: true,
        granted: { cpu: Math.min(request.cpu, direct.record.cpu), memoryMb: Math.min(request.memoryMb, direct.record.memoryMb) },
        records,
        chosen: direct.target,
        reason: `${direct.target.nodeId} 直接允许`,
      };
    }

    if (partials.length > 0) {
      partials.sort((a, b) => b.record.cpu - a.record.cpu || b.record.memoryMb - a.record.memoryMb);
      const best = partials[0]!;
      const enough = best.record.cpu >= request.cpu * PARTIAL_RATIO && best.record.memoryMb >= request.memoryMb * PARTIAL_RATIO;
      return {
        ok: enough,
        granted: { cpu: Math.min(request.cpu, best.record.cpu), memoryMb: Math.min(request.memoryMb, best.record.memoryMb) },
        records,
        chosen: best.target,
        reason: enough
          ? `无人直接同意，采用可借最多的一台：${best.target.nodeId}`
          : `可借最多的 ${best.target.nodeId} 也不足 50%，本轮放弃`,
      };
    }

    return { ok: false, granted: { cpu: 0, memoryMb: 0 }, records, chosen: null, reason: '所有机器都拒绝或忙碌' };
  }

  /** 问人 + 超时；超时按「可借一部分」处理。 */
  private async askWithTimeout(target: ProbeTarget, request: ProbeRequest): Promise<ProbeAnswer> {
    let timer: NodeJS.Timeout | null = null;
    try {
      const answer = await Promise.race([
        this.options.askHuman(target, request),
        new Promise<ProbeAnswer>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), this.options.timeoutMs);
        }),
      ]);
      return answer;
    } catch (error) {
      this.options.log.warn('询问失败，按超时处理', { nodeId: target.nodeId, error: (error as Error).message });
      return 'timeout';
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
}
