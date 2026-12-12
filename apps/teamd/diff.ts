/**
 * 行级差异（unified diff 风格）。
 *
 * 用途：冲突预览里给负责人看「先提交版」和「后提交版」到底哪些行不同。
 * 长程序文件可能改很多处，所以输出的是**带上下文的 hunks**（默认每处保留 3 行上下文），
 * 而不是两边全文——界面按 hunk 折叠浏览即可。
 *
 * 纯函数、无 IO，便于单测。
 *
 * @module teamd/diff
 */

export type DiffRow =
  | { type: 'hunk'; header: string }
  | { type: 'context'; a: number; b: number; text: string }
  | { type: 'add'; a: null; b: number; text: string }
  | { type: 'remove'; a: number; b: null; text: string };

export type DiffResult = {
  rows: DiffRow[];
  /** 新增行数 */
  add: number;
  /** 删除行数 */
  remove: number;
  /** 内容完全一致 */
  identical: boolean;
  /** 太长被截断（只比较了前 N 行，或输出 hunk 数被截断） */
  truncated: boolean;
};

export type DiffOptions = {
  /** 每处改动前后保留的上下文行数 */
  context?: number;
  /** 单侧最多比较多少行（防止超大文件把界面/服务拖死） */
  maxLines?: number;
  /** 最多输出多少个 hunk */
  maxHunks?: number;
};

const DEFAULT_CONTEXT = 3;
const DEFAULT_MAX_LINES = 1200;
const DEFAULT_MAX_HUNKS = 40;

/** 把文本切成行；null/undefined 视为空文件（0 行）。 */
export function splitLines(text: string | null | undefined): string[] {
  if (text === null || text === undefined || text === '') return [];
  const normalized = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const lines = normalized.split('\n');
  // 末尾换行不额外算一行
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

type Op = { type: 'context' | 'add' | 'remove'; a: number | null; b: number | null; text: string };

/** 经典 LCS 动态规划（限制规模；超限由调用方降级）。 */
function diffOps(earlier: string[], later: string[]): { ops: Op[]; add: number; remove: number } {
  const n = earlier.length;
  const m = later.length;
  // dp[i][j] = earlier[i..] 与 later[j..] 的最长公共子序列长度
  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      const index = i * width + j;
      dp[index] =
        earlier[i] === later[j]
          ? dp[(i + 1) * width + (j + 1)]! + 1
          : Math.max(dp[(i + 1) * width + j]!, dp[i * width + (j + 1)]!);
    }
  }
  const ops: Op[] = [];
  let add = 0;
  let remove = 0;
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (earlier[i] === later[j]) {
      ops.push({ type: 'context', a: i + 1, b: j + 1, text: earlier[i]! });
      i += 1;
      j += 1;
      continue;
    }
    if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
      ops.push({ type: 'remove', a: i + 1, b: null, text: earlier[i]! });
      remove += 1;
      i += 1;
      continue;
    }
    ops.push({ type: 'add', a: null, b: j + 1, text: later[j]! });
    add += 1;
    j += 1;
  }
  while (i < n) {
    ops.push({ type: 'remove', a: i + 1, b: null, text: earlier[i]! });
    remove += 1;
    i += 1;
  }
  while (j < m) {
    ops.push({ type: 'add', a: null, b: j + 1, text: later[j]! });
    add += 1;
    j += 1;
  }
  return { ops, add, remove };
}

/**
 * 生成行级差异。两侧都为空时 identical=true、rows=[]。
 */
export function unifiedDiff(
  earlierText: string | null | undefined,
  laterText: string | null | undefined,
  options: DiffOptions = {},
): DiffResult {
  const context = Math.max(0, options.context ?? DEFAULT_CONTEXT);
  const maxLines = Math.max(1, options.maxLines ?? DEFAULT_MAX_LINES);
  const maxHunks = Math.max(1, options.maxHunks ?? DEFAULT_MAX_HUNKS);

  const earlierAll = splitLines(earlierText);
  const laterAll = splitLines(laterText);
  const truncated = earlierAll.length > maxLines || laterAll.length > maxLines;
  const earlier = earlierAll.slice(0, maxLines);
  const later = laterAll.slice(0, maxLines);

  if (earlier.length === 0 && later.length === 0) {
    return { rows: [], add: 0, remove: 0, identical: true, truncated };
  }

  const { ops, add, remove } = diffOps(earlier, later);
  if (add === 0 && remove === 0) {
    return { rows: [], add: 0, remove: 0, identical: true, truncated };
  }

  // 把连续改动合并成 hunk（前后各留 context 行）
  const rows: DiffRow[] = [];
  let hunks = 0;
  let index = 0;
  let truncatedHunks = false;
  while (index < ops.length) {
    // 跳过与前一处 hunk 重叠的上下文
    let changeStart = index;
    while (changeStart < ops.length && ops[changeStart]!.type === 'context') changeStart += 1;
    if (changeStart >= ops.length) break;
    const start = Math.max(0, changeStart - context);
    let changeEnd = changeStart;
    while (changeEnd < ops.length && ops[changeEnd]!.type !== 'context') changeEnd += 1;
    // 向后扩展上下文，并把距离很近的改动并进同一个 hunk
    let end = Math.min(ops.length, changeEnd + context);
    while (end < ops.length) {
      let nextChange = end;
      while (nextChange < ops.length && ops[nextChange]!.type === 'context') nextChange += 1;
      if (nextChange >= ops.length) break;
      if (nextChange - end > context * 2) break;
      let nextChangeEnd = nextChange;
      while (nextChangeEnd < ops.length && ops[nextChangeEnd]!.type !== 'context') nextChangeEnd += 1;
      end = Math.min(ops.length, nextChangeEnd + context);
    }

    if (hunks >= maxHunks) {
      truncatedHunks = true;
      break;
    }

    const slice = ops.slice(start, end);
    const first = slice[0]!;
    const last = slice[slice.length - 1]!;
    const aStart = first.a ?? (slice.find((op) => op.a !== null)?.a ?? 0);
    const bStart = first.b ?? (slice.find((op) => op.b !== null)?.b ?? 0);
    const aCount = slice.filter((op) => op.type !== 'add').length;
    const bCount = slice.filter((op) => op.type !== 'remove').length;
    rows.push({
      type: 'hunk',
      header: `@@ -${aStart},${aCount} +${bStart},${bCount} @@`,
    });
    for (const op of slice) rows.push(op as DiffRow);
    hunks += 1;
    index = end;
  }

  return { rows, add, remove, identical: false, truncated: truncated || truncatedHunks };
}
