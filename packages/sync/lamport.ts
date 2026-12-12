/**
 * Lamport 时钟与确定性排序。
 * 排序键恒为 (lamport, origin)：所有节点对同一事件集算出同一顺序。
 */
import { LamportClock, compareLamport, sortByLamport } from '../platform/clock.ts';
import type { TeamEvent } from '../protocol/types.ts';

export { LamportClock, compareLamport, sortByLamport };

/** 全序排序：不修改入参，稳定可复现。 */
export function orderEvents(events: TeamEvent[]): TeamEvent[] {
  return [...events].sort((a, b) =>
    compareLamport(
      { lamport: a.lamport, origin: a.origin, eventId: a.eventId },
      { lamport: b.lamport, origin: b.origin, eventId: b.eventId },
    ),
  );
}

/** 按 eventId 去重，保留先出现的那条（内容相同，无差别）。 */
export function dedupeEvents(events: TeamEvent[]): TeamEvent[] {
  const seen = new Set<string>();
  const out: TeamEvent[] = [];
  for (const event of events) {
    if (seen.has(event.eventId)) continue;
    seen.add(event.eventId);
    out.push(event);
  }
  return out;
}

/** 多路合并：去重 + 定序。乱序到达的测试就靠它。 */
export function mergeEventLists(...lists: TeamEvent[][]): TeamEvent[] {
  return orderEvents(dedupeEvents(lists.flat()));
}

/** 用收到的事件推进本地时钟：local = max(local, remote) + 1。 */
export function advanceClock(clock: LamportClock, events: TeamEvent[]): number {
  let value = clock.peek();
  for (const event of events) value = clock.observe(event.lamport);
  return value;
}

/** a 是否严格晚于 b（用于「新消息」判定，不使用物理时间）。 */
export function isAfter(a: TeamEvent, b: TeamEvent): boolean {
  return (
    compareLamport(
      { lamport: a.lamport, origin: a.origin, eventId: a.eventId },
      { lamport: b.lamport, origin: b.origin, eventId: b.eventId },
    ) > 0
  );
}

/** 事件集的最大 lamport（用于游标）。 */
export function maxLamportOf(events: TeamEvent[], fallback = 0): number {
  let value = fallback;
  for (const event of events) if (event.lamport > value) value = event.lamport;
  return value;
}

/** 同一 origin 的事件链是否连续（哈希链自洽）。 */
export function chainOk(events: TeamEvent[]): boolean {
  const byOrigin = new Map<string, TeamEvent[]>();
  for (const event of events) {
    const list = byOrigin.get(event.origin) ?? [];
    list.push(event);
    byOrigin.set(event.origin, list);
  }
  for (const list of byOrigin.values()) {
    const sorted = list.slice().sort((a, b) => a.lamport - b.lamport);
    for (let i = 1; i < sorted.length; i += 1) {
      if (sorted[i]!.prevHash !== sorted[i - 1]!.eventId) return false;
    }
  }
  return true;
}
