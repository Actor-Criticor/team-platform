/**
 * 本地事件日志：产生本地事件（哈希链 + Lamport）、幂等接收远端事件。
 * eventId = 规范化 body 的 sha256，重复即忽略。
 */
import { canonicalJson, sha256Hex } from '../platform/encoding.ts';
import { LamportClock } from '../platform/clock.ts';
import { EV } from '../protocol/events.ts';
import { eventBodyOf, validateEvent } from '../protocol/validate.ts';
import { createLogger, silentLogger } from '../core/log.ts';
import type { Logger, Store } from '../protocol/contracts.ts';
import type { Actor, TeamEvent } from '../protocol/types.ts';

export type EventLogOptions = {
  store: Store;
  nodeId: string;
  clock?: LamportClock;
  log?: Logger;
  /** 本机事件是否需要进 outbox（Hub 端不需要） */
  enqueueOutbox?: boolean;
};

export class EventLogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EventLogError';
  }
}

export class EventLog {
  private store: Store;
  private nodeId: string;
  private clock: LamportClock;
  private log: Logger;
  private enqueueOutbox: boolean;

  constructor(options: EventLogOptions) {
    this.store = options.store;
    this.nodeId = options.nodeId;
    this.clock = options.clock ?? new LamportClock(options.nodeId, 0);
    this.log = options.log ?? silentLogger();
    this.enqueueOutbox = options.enqueueOutbox ?? true;
  }

  get lamport(): LamportClock {
    return this.clock;
  }

  /** 启动时用本地最大 lamport 校准时钟。 */
  restore(projectId: string): void {
    const max = this.store.maxLamport(projectId);
    if (max > this.clock.peek()) this.clock.reset(max);
  }

  computeId(event: Omit<TeamEvent, 'eventId'>): string {
    return sha256Hex(canonicalJson(eventBodyOf({ ...event, eventId: '' } as TeamEvent)));
  }

  /** 生成一条本地事件（尚未落库）。 */
  createLocal(input: {
    projectId: string;
    type: string;
    payload: unknown;
    actor: Actor;
    refs?: string[];
    createdAt?: number;
  }): TeamEvent {
    const lamport = this.clock.tick();
    const prevHash = this.store.lastEventHashByOrigin(input.projectId, this.nodeId);
    const draft: Omit<TeamEvent, 'eventId'> = {
      projectId: input.projectId,
      lamport,
      origin: this.nodeId,
      type: input.type,
      actor: input.actor,
      payload: input.payload ?? null,
      refs: input.refs ?? [],
      createdAt: input.createdAt ?? Date.now(),
      prevHash,
    };
    return { eventId: this.computeId(draft), ...draft };
  }

  /** 落库并（可选）入 outbox；返回该事件是否为新事件。 */
  append(event: TeamEvent): boolean {
    const check = validateEvent(event);
    if (!check.ok) throw new EventLogError(`事件不合法：${check.errors.join('；')}`);
    const expected = this.computeId(event);
    if (expected !== event.eventId) {
      throw new EventLogError(`事件指纹不匹配：声明 ${event.eventId} 实际 ${expected}`);
    }
    const before = this.store.eventCount(event.projectId);
    this.store.appendEvent(event);
    const after = this.store.eventCount(event.projectId);
    const isNew = after > before;
    if (isNew) {
      // 只对远端事件推进时钟；本地事件在 createLocal 时已经 tick 过
      if (event.origin !== this.nodeId) this.clock.observe(event.lamport);
      if (this.enqueueOutbox && event.origin === this.nodeId) this.store.enqueueOutbox(event.eventId);
    }
    return isNew;
  }

  /** 接收远端事件（幂等）。 */
  appendRemote(event: TeamEvent): boolean {
    return this.append(event);
  }

  listSince(projectId: string, lamport: number, limit = 500): TeamEvent[] {
    return this.store.eventsSince(projectId, lamport, limit);
  }

  list(projectId: string, limit = 1000): TeamEvent[] {
    return this.store.latestEvents(projectId, limit);
  }

  outbox(limit = 200): TeamEvent[] {
    const ids = this.store.listOutbox(limit);
    return (this.store as any).getEventsByIds(ids) as TeamEvent[];
  }

  markSent(eventIds: string[]): void {
    this.store.markOutboxSent(eventIds);
  }

  /** 校验某 origin 的哈希链（分叉检测）。 */
  verifyChain(projectId: string): { ok: boolean; brokenAt?: string } {
    const events = this.list(projectId, 10000);
    const byOrigin = new Map<string, TeamEvent[]>();
    for (const event of events) {
      const list = byOrigin.get(event.origin) ?? [];
      list.push(event);
      byOrigin.set(event.origin, list);
    }
    for (const [origin, list] of byOrigin) {
      const sorted = list.slice().sort((a, b) => a.lamport - b.lamport);
      for (let i = 1; i < sorted.length; i += 1) {
        if (sorted[i]!.prevHash !== sorted[i - 1]!.eventId) {
          return { ok: false, brokenAt: `${origin}#${sorted[i]!.lamport}` };
        }
      }
    }
    return { ok: true };
  }

  /** 便捷：发一条消息（#human / #agents / #pool）。 */
  postMessage(input: {
    projectId: string;
    actor: Actor;
    channel: 'human' | 'agents' | 'pool';
    text: string;
    refs: string[];
    kind?: string;
  }): TeamEvent {
    if (input.channel === 'agents' && input.refs.length === 0) {
      throw new EventLogError('#agents 频道的消息必须带引用（快照/文件/任务），否则只是提议');
    }
    const event = this.createLocal({
      projectId: input.projectId,
      type: EV.MESSAGE_POSTED,
      actor: input.actor,
      refs: input.refs,
      payload: {
        channel: input.channel,
        text: input.text,
        kind: input.kind ?? 'note',
        refs: input.refs,
      },
    });
    this.append(event);
    this.log.debug('message posted', { channel: input.channel, eventId: event.eventId });
    return event;
  }
}
