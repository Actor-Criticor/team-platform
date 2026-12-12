/**
 * 三方合并与冲突判定。
 *
 * 文件级规则（《架构.md》7.3，丢更新防护的唯一实现）：
 *   base == head        → 只有我改 → 采纳 mine
 *   base == mine        → 只有别人改 → 采纳 head
 *   mine == head        → 两边一样 → 采纳
 *   三者相同            → 都没改 → 采纳
 *   三个都不同          → 冲突（一律上报，禁止静默处理）
 *
 * 行级合并（lineMerge）只在人确认「合并」动作时使用，属 P1 能力。
 */
import { splitLinesKeepEol, lineBody } from '../platform/encoding.ts';
import { pathKey } from '../platform/path.ts';
import { filesByKey, normalizeFiles, sealManifest } from './manifest.ts';
import type { FileEntry, Manifest, MergeConflict, MergeResult } from '../protocol/types.ts';

export type ThreeWayInput = {
  base: Manifest | null;
  head: Manifest | null;
  mine: Manifest;
};

export type ThreeWayMeta = {
  author: string;
  message: string;
  createdAt?: number;
};

export type PathAction = 'keep-head' | 'take-mine' | 'delete' | 'keep' | 'conflict';

export type PathDecision = {
  path: string;
  action: PathAction;
  base: FileEntry | null;
  head: FileEntry | null;
  mine: FileEntry | null;
};

function sameEntry(a: FileEntry | null, b: FileEntry | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return a.hash === b.hash && a.size === b.size;
}

/** 单路径判决，严格按 7.3 表格。 */
export function decidePath(
  base: FileEntry | null,
  head: FileEntry | null,
  mine: FileEntry | null,
): { action: PathAction; conflict: boolean } {
  if (sameEntry(mine, head)) return { action: 'keep', conflict: false };
  if (sameEntry(base, head)) return { action: mine === null ? 'delete' : 'take-mine', conflict: false };
  if (sameEntry(base, mine)) return { action: 'keep-head', conflict: false };
  return { action: 'conflict', conflict: true };
}

/** 三方合并（文件级）。返回的新清单 snapshotId 为 null，由提交层封口。 */
export function mergeThreeWay(input: ThreeWayInput, meta: ThreeWayMeta): MergeResult {
  const baseMap = filesByKey(input.base?.files ?? {});
  const headMap = filesByKey(input.head?.files ?? {});
  const mineMap = filesByKey(input.mine.files);

  const keys = new Set<string>([...baseMap.keys(), ...headMap.keys(), ...mineMap.keys()]);
  const decisions: PathDecision[] = [];
  const conflicts: MergeConflict[] = [];

  for (const key of keys) {
    const base = baseMap.get(key)?.entry ?? null;
    const head = headMap.get(key)?.entry ?? null;
    const mine = mineMap.get(key)?.entry ?? null;
    const relPath = mineMap.get(key)?.path ?? headMap.get(key)?.path ?? baseMap.get(key)?.path ?? key;
    const verdict = decidePath(base, head, mine);
    decisions.push({ path: relPath, action: verdict.action, base, head, mine });
    if (verdict.conflict) conflicts.push({ path: relPath, base, head, mine });
  }

  if (conflicts.length > 0) {
    conflicts.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { ok: false, conflicts };
  }

  const files: Record<string, FileEntry> = {};
  // 以 head 为底，再应用 mine 的采纳/删除
  for (const item of headMap.values()) files[item.path] = item.entry;
  for (const decision of decisions) {
    if (decision.action === 'take-mine' && decision.mine !== null) {
      files[decision.path] = decision.mine;
    }
    if (decision.action === 'delete') delete files[decision.path];
  }

  const manifest = sealManifest({
    snapshotId: null,
    parent: input.head?.snapshotId ?? null,
    author: meta.author,
    message: meta.message,
    createdAt: meta.createdAt ?? Date.now(),
    files: normalizeFiles(files),
  });

  return { ok: true, manifest, autoMerged: [] };
}

/* ------------------------------------------------------------------ */
/* 行级三方合并（P1：仅供人确认后的「合并」动作）                        */
/* ------------------------------------------------------------------ */

export type LineMergeResult =
  | { ok: true; text: string; mergedRegions: number }
  | { ok: false; conflicts: number };

type Hunk = { start: number; end: number; lines: string[]; side: 'mine' | 'head' };

const MAX_LINES_FOR_LCS = 4000;

/** 基于 LCS 的差异块；两文件任一行数超限则拒绝（宁可报冲突，不赌性能）。 */
export function diffHunks(base: string[], other: string[]): { start: number; end: number; lines: string[] }[] {
  const n = base.length;
  const m = other.length;
  if (n > MAX_LINES_FOR_LCS || m > MAX_LINES_FOR_LCS) {
    if (!(n === m && base.every((line, index) => line === other[index]))) {
      throw new LineMergeTooLargeError();
    }
  }
  const width = m + 1;
  const table = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        lineBody(base[i]!) === lineBody(other[j]!)
          ? table[(i + 1) * width + j + 1]! + 1
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }

  const hunks: { start: number; end: number; lines: string[] }[] = [];
  let i = 0;
  let j = 0;
  let pending: { start: number; lines: string[] } | null = null;
  while (i < n || j < m) {
    if (i < n && j < m && lineBody(base[i]!) === lineBody(other[j]!)) {
      if (pending !== null) {
        hunks.push({ start: pending.start, end: i, lines: pending.lines });
        pending = null;
      }
      i += 1;
      j += 1;
      continue;
    }
    if (pending === null) pending = { start: i, lines: [] };
    const down = i < n ? table[(i + 1) * width + j]! : -1;
    const right = j < m ? table[i * width + j + 1]! : -1;
    if (j >= m || (i < n && down >= right)) {
      i += 1;
    } else {
      pending.lines.push(other[j]!);
      j += 1;
    }
  }
  if (pending !== null) hunks.push({ start: pending.start, end: i, lines: pending.lines });
  return hunks;
}

export class LineMergeTooLargeError extends Error {
  constructor() {
    super('文本超过行级合并上限，请人工处理');
    this.name = 'LineMergeTooLargeError';
  }
}

/**
 * 行级三方合并：两侧改动不落在同一区域则合并，否则报冲突数。
 * 不改变未改动行的原始行尾（CRLF/LF 原样保留）。
 */
export function lineMerge(baseText: string, mineText: string, headText: string): LineMergeResult {
  const base = splitLinesKeepEol(baseText);
  const mine = splitLinesKeepEol(mineText);
  const head = splitLinesKeepEol(headText);

  let mineHunks: Hunk[];
  let headHunks: Hunk[];
  try {
    mineHunks = diffHunks(base, mine).map((h) => ({ ...h, side: 'mine' as const }));
    headHunks = diffHunks(base, head).map((h) => ({ ...h, side: 'head' as const }));
  } catch (error) {
    if (error instanceof LineMergeTooLargeError) return { ok: false, conflicts: 1 };
    throw error;
  }

  const all = [...mineHunks, ...headHunks].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: string[] = [];
  let cursor = 0;
  let mergedRegions = 0;
  let conflicts = 0;
  let index = 0;

  while (index < all.length) {
    const regionStart = all[index]!.start;
    let regionEnd = all[index]!.end;
    const region: Hunk[] = [all[index]!];
    index += 1;
    while (index < all.length && all[index]!.start <= regionEnd && all[index]!.start < regionEnd + 1) {
      const next = all[index]!;
      // 相同位置的纯插入也算同一区域，交给冲突判定
      if (next.start <= regionEnd) {
        region.push(next);
        regionEnd = Math.max(regionEnd, next.end);
        index += 1;
        continue;
      }
      break;
    }

    for (let k = cursor; k < regionStart; k += 1) out.push(base[k]!);

    const mineSide = region.filter((h) => h.side === 'mine');
    const headSide = region.filter((h) => h.side === 'head');
    if (mineSide.length > 0 && headSide.length > 0) {
      const identical =
        mineSide.length === 1 &&
        headSide.length === 1 &&
        mineSide[0]!.start === headSide[0]!.start &&
        mineSide[0]!.end === headSide[0]!.end &&
        mineSide[0]!.lines.join('') === headSide[0]!.lines.join('');
      if (!identical) {
        conflicts += 1;
        for (let k = regionStart; k < regionEnd; k += 1) out.push(base[k]!);
        cursor = regionEnd;
        continue;
      }
      for (const line of mineSide[0]!.lines) out.push(line);
      mergedRegions += 1;
      cursor = regionEnd;
      continue;
    }

    // 只有一侧动了这个区域：按行首位置拼回去
    let position = regionStart;
    const side = (mineSide.length > 0 ? mineSide : headSide).slice().sort((a, b) => a.start - b.start);
    for (const hunk of side) {
      for (let k = position; k < hunk.start; k += 1) out.push(base[k]!);
      for (const line of hunk.lines) out.push(line);
      position = hunk.end;
    }
    for (let k = position; k < regionEnd; k += 1) out.push(base[k]!);
    mergedRegions += 1;
    cursor = regionEnd;
  }

  for (let k = cursor; k < base.length; k += 1) out.push(base[k]!);

  if (conflicts > 0) return { ok: false, conflicts };
  return { ok: true, text: out.join(''), mergedRegions };
}

/** 供 UI 展示的冲突摘要。 */
export function describeConflicts(conflicts: MergeConflict[]): string {
  if (conflicts.length === 0) return '无冲突';
  const shown = conflicts.slice(0, 5).map((c) => c.path);
  const rest = conflicts.length - shown.length;
  return `冲突 ${conflicts.length} 处：${shown.join('、')}${rest > 0 ? ` 等 ${rest} 个` : ''}`;
}

/** 冲突路径去重（大小写不敏感）。 */
export function uniqueConflictPaths(conflicts: MergeConflict[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const conflict of conflicts) {
    const key = pathKey(conflict.path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(conflict.path);
  }
  return out;
}
