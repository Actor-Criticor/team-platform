/**
 * 变更统计：给提交说明、审批摘要、工作台展示提供「+行 -行」。
 * 不做模型总结——只是 diff 统计。
 */
import { splitLinesKeepEol, lineBody } from '../platform/encoding.ts';
import { diffHunks, LineMergeTooLargeError } from './merge.ts';
import type { Manifest } from '../protocol/types.ts';
import { diffManifests } from './manifest.ts';

export type DiffStat = { add: number; del: number };

/** 行级增删统计（LCS）；超大文件退化为行数差。 */
export function diffStat(oldText: string, newText: string): DiffStat {
  if (oldText === newText) return { add: 0, del: 0 };
  const base = splitLinesKeepEol(oldText);
  const next = splitLinesKeepEol(newText);
  try {
    const hunks = diffHunks(base, next);
    let add = 0;
    let del = 0;
    for (const hunk of hunks) {
      add += hunk.lines.length;
      del += hunk.end - hunk.start;
    }
    return { add, del };
  } catch (error) {
    if (!(error instanceof LineMergeTooLargeError)) throw error;
    return { add: next.length, del: base.length };
  }
}

export type UnifiedLine = { kind: ' ' | '+' | '-' | '@'; text: string };

/** 极简 unified diff，只用于人眼预览，不追求 git 级格式。 */
export function unifiedDiff(
  oldText: string,
  newText: string,
  options: { context?: number; maxLines?: number } = {},
): string {
  const context = options.context ?? 2;
  const maxLines = options.maxLines ?? 400;
  const base = splitLinesKeepEol(oldText);
  const next = splitLinesKeepEol(newText);
  let hunks: { start: number; end: number; lines: string[] }[] = [];
  try {
    hunks = diffHunks(base, next);
  } catch (error) {
    if (!(error instanceof LineMergeTooLargeError)) throw error;
    return `文件过大，仅显示行数：${base.length} → ${next.length}\n`;
  }
  if (hunks.length === 0) return '';
  const out: string[] = [];
  let emitted = 0;
  for (const hunk of hunks) {
    if (emitted >= maxLines) {
      out.push('…（已截断）');
      break;
    }
    const from = Math.max(0, hunk.start - context);
    const to = Math.min(base.length, hunk.end + context);
    out.push(`@@ -${from + 1},${to - from} +${from + 1},${to - from} @@`);
    for (let i = from; i < hunk.start; i += 1) out.push(` ${lineBody(base[i]!)}`);
    for (let i = hunk.start; i < hunk.end; i += 1) {
      out.push(`-${lineBody(base[i]!)}`);
      emitted += 1;
    }
    for (const line of hunk.lines) {
      out.push(`+${lineBody(line)}`);
      emitted += 1;
    }
    for (let i = hunk.end; i < to; i += 1) out.push(` ${lineBody(base[i]!)}`);
    if (emitted >= maxLines) {
      out.push('…（已截断）');
      break;
    }
  }
  return out.join('\n');
}

export type FileChangeSummary = { path: string; add: number; del: number; status: string };

/**
 * 生成提交说明骨架：文件数 + 增删行。
 * 人可以不写说明，系统也能给出可读摘要（模板，不是模型）。
 */
export function summarizeManifestChange(
  from: Manifest | null,
  to: Manifest | null,
  texts: (hash: string) => string | null,
): { text: string; totalAdd: number; totalDel: number; files: FileChangeSummary[] } {
  const diff = diffManifests(from, to);
  const files: FileChangeSummary[] = [];
  let totalAdd = 0;
  let totalDel = 0;
  const paths = [
    ...diff.added.map((p) => ({ path: p, status: '新增' })),
    ...diff.changed.map((p) => ({ path: p, status: '修改' })),
    ...diff.removed.map((p) => ({ path: p, status: '删除' })),
  ];
  for (const item of paths) {
    const before = from?.files[item.path];
    const after = to?.files[item.path];
    const oldText = before === undefined ? '' : (texts(before.hash) ?? '');
    const newText = after === undefined ? '' : (texts(after.hash) ?? '');
    const stat = before === undefined || after === undefined
      ? { add: after === undefined ? 0 : splitLinesKeepEol(newText).length, del: before === undefined ? 0 : splitLinesKeepEol(oldText).length }
      : diffStat(oldText, newText);
    files.push({ path: item.path, add: stat.add, del: stat.del, status: item.status });
    totalAdd += stat.add;
    totalDel += stat.del;
  }
  const text =
    files.length === 0
      ? '无文件变更'
      : `${files.length} 个文件：${files
          .slice(0, 4)
          .map((f) => `${f.path} (+${f.add}/-${f.del})`)
          .join('、')}${files.length > 4 ? ' 等' : ''}　合计 +${totalAdd}/-${totalDel}`;
  return { text, totalAdd, totalDel, files };
}

/** 人可读的「多久以前」。 */
export function humanAge(ms: number): string {
  const value = Math.max(0, ms);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (value < minute) return `${Math.max(1, Math.round(value / 1000))} 秒`;
  if (value < hour) return `${Math.round(value / minute)} 分钟`;
  if (value < day) return `${Math.floor(value / hour)} 小时 ${Math.round((value % hour) / minute)} 分`;
  return `${Math.floor(value / day)} 天 ${Math.round((value % day) / hour)} 小时`;
}
