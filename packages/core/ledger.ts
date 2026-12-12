/**
 * 台账：只追加不改，推翻旧结论 = 新条目 + supersedes。
 * 每条必须有引用；无引用的结论不得被下游引用（这里直接拒绝写入）。
 */
import { canonicalJson, sha256Hex } from '../platform/encoding.ts';
import { EV, LEDGER_KINDS } from '../protocol/events.ts';
import { validateLedgerRefs } from '../protocol/validate.ts';
import { classifyText } from './classify.ts';
import { createLogger, silentLogger } from './log.ts';
import type { Logger } from '../protocol/contracts.ts';
import type { LedgerAppendInput } from '../protocol/contracts.ts';
import type { LedgerEntry, LedgerKind, TeamEvent } from '../protocol/types.ts';

export type LedgerDeps = {
  store: {
    appendLedger(entry: LedgerEntry): void;
    listLedger(projectId: string, limit?: number): LedgerEntry[];
  };
  bus: { emit(type: string, payload: unknown, refs?: string[], actor?: any): TeamEvent };
  log?: Logger;
};

export class LedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerError';
  }
}

export class Ledger {
  private store: LedgerDeps['store'];
  private bus: LedgerDeps['bus'];
  private log: Logger;

  constructor(deps: LedgerDeps) {
    this.store = deps.store;
    this.bus = deps.bus;
    this.log = deps.log ?? silentLogger();
  }

  append(input: LedgerAppendInput): LedgerEntry {
    const body = String(input.body ?? '').trim();
    if (body === '') throw new LedgerError('台账内容不能为空');
    if (!LEDGER_KINDS.includes(input.kind)) throw new LedgerError(`未知台账类型：${input.kind}`);
    const refCheck = validateLedgerRefs(input.refs);
    if (!refCheck.ok) throw new LedgerError(refCheck.reason ?? '引用非法');
    if (input.supersedes !== undefined && input.supersedes !== null) {
      const existing = this.store.listLedger(input.projectId, 1000);
      if (!existing.some((entry) => entry.entryId === input.supersedes)) {
        throw new LedgerError(`被替代的条目不存在：${input.supersedes}`);
      }
    }
    const entryId = sha256Hex(
      canonicalJson({
        projectId: input.projectId,
        kind: input.kind,
        body,
        refs: input.refs,
        author: input.author,
        supersedes: input.supersedes ?? null,
      }),
    );
    const entry: LedgerEntry = {
      entryId,
      projectId: input.projectId,
      kind: input.kind,
      body,
      refs: [...input.refs],
      author: input.author,
      createdAt: Date.now(),
      supersedes: input.supersedes ?? null,
    };
    this.store.appendLedger(entry);
    this.bus.emit(
      EV.LEDGER_APPENDED,
      {
        entryId,
        kind: entry.kind,
        body: entry.body,
        refs: entry.refs,
        author: entry.author,
        createdAt: entry.createdAt,
        supersedes: entry.supersedes,
      },
      entry.refs,
    );
    this.log.info('ledger appended', { entryId, kind: entry.kind });
    return entry;
  }

  list(projectId: string, limit = 200): LedgerEntry[] {
    return this.store.listLedger(projectId, limit);
  }

  /** 未验证/待定的条目：论文不得引用。 */
  pendingEntries(projectId: string): LedgerEntry[] {
    return this.list(projectId, 1000).filter((entry) => entry.kind === 'pending');
  }

  /** 被替代条目集合，用于「引用已过期」提示。 */
  supersededIds(projectId: string): Set<string> {
    const ids = new Set<string>();
    for (const entry of this.list(projectId, 1000)) {
      if (entry.supersedes !== null) ids.add(entry.supersedes);
    }
    return ids;
  }

  /** 只给出计数的摘要，注入会话时避免上下文爆炸。 */
  summary(projectId: string): { total: number; byKind: Record<LedgerKind, number>; pending: number } {
    const entries = this.list(projectId, 1000);
    const byKind = {
      assumption: 0,
      symbol: 0,
      param: 0,
      result: 0,
      decision: 0,
      pending: 0,
      blocker: 0,
    } as Record<LedgerKind, number>;
    for (const entry of entries) byKind[entry.kind] += 1;
    return { total: entries.length, byKind, pending: byKind.pending };
  }
}

/**
 * 自动抽取：消息 → 候选 → 台账。
 * 只在有引用时写入；没有引用的候选静默丢弃（人可手补）。
 */
export function autoCaptureFromMessage(
  ledger: Ledger,
  input: { projectId: string; author: string; text: string; refs: string[]; kind?: string },
): LedgerEntry[] {
  const written: LedgerEntry[] = [];
  const match = classifyText(input.text);
  if (match === null) return written;
  if (input.refs.length === 0) return written;
  try {
    written.push(
      ledger.append({
        projectId: input.projectId,
        kind: match.kind,
        body: match.excerpt,
        refs: input.refs,
        author: input.author,
      }),
    );
  } catch {
    // 抽取失败不阻塞消息发送：台账是增强项
  }
  return written;
}
