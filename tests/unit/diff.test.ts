/**
 * 行级差异单测：冲突「看差异」的数据来源。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { splitLines, unifiedDiff } from '../../apps/teamd/diff.ts';

test('splitLines：统一换行、末尾换行不多算一行、空内容 0 行', () => {
  assert.deepEqual(splitLines('a\r\nb\r\n'), ['a', 'b']);
  assert.deepEqual(splitLines('a\nb'), ['a', 'b']);
  assert.deepEqual(splitLines(''), []);
  assert.deepEqual(splitLines(null), []);
});

test('完全一致：identical=true 且没有 hunk', () => {
  const result = unifiedDiff('a\nb\nc\n', 'a\nb\nc\n');
  assert.equal(result.identical, true);
  assert.equal(result.add, 0);
  assert.equal(result.remove, 0);
  assert.deepEqual(result.rows, []);
});

test('单行参数不同：只产出 1 个 hunk，且带上下文', () => {
  const result = unifiedDiff('alpha=0.7\nbeta=0.2\n', 'alpha=0.3\nbeta=0.2\n');
  assert.equal(result.identical, false);
  assert.equal(result.add, 1);
  assert.equal(result.remove, 1);
  const hunks = result.rows.filter((row) => row.type === 'hunk');
  assert.equal(hunks.length, 1);
  const text = result.rows
    .filter((row) => row.type === 'add' || row.type === 'remove' || row.type === 'context')
    .map((row) => `${row.type === 'add' ? '+' : row.type === 'remove' ? '-' : ' '}${row.text}`);
  assert.deepEqual(text, ['-alpha=0.7', '+alpha=0.3', ' beta=0.2']);
});

test('长程序文件多处改动：按距离拆成多个 hunk', () => {
  const baselines = [];
  for (let i = 0; i < 40; i += 1) baselines.push(`line ${i}`);
  const earlier = baselines.join('\n');
  const laterLines = [...baselines];
  laterLines[2] = 'line 2 (改名)';
  laterLines[30] = 'line 30 (改名)';
  laterLines.splice(20, 0, 'line 新增');
  const result = unifiedDiff(earlier, laterLines.join('\n'));
  const hunks = result.rows.filter((row) => row.type === 'hunk');
  assert.equal(hunks.length, 3, '三处相距较远的改动应各成一个 hunk');
  // 两处改名 = 2 add + 2 remove；中间插入一行 = 1 add
  assert.equal(result.add, 3);
  assert.equal(result.remove, 2);
  // 每个 hunk 的上下文不应超过 3 行/侧
  const added = result.rows.filter((row) => row.type === 'add');
  assert.equal(added.length, 3);
});

test('新增文件（先提交版为空）：全部是 add 行', () => {
  const result = unifiedDiff(null, 'a\nb\n');
  assert.equal(result.remove, 0);
  assert.equal(result.add, 2);
  assert.ok(result.rows.every((row) => row.type !== 'remove'));
});

test('删除文件（后提交版为空）：全部是 remove 行', () => {
  const result = unifiedDiff('a\nb\n', null);
  assert.equal(result.add, 0);
  assert.equal(result.remove, 2);
});

test('超长文件：截断标记 + 行数上限', () => {
  const many = Array.from({ length: 50 }, (_, index) => `row ${index}`).join('\n');
  const result = unifiedDiff(many, `${many}\nrow new`, { maxLines: 20 });
  assert.equal(result.truncated, true);
});

test('限制 hunk 数量时标记截断', () => {
  const lines = Array.from({ length: 100 }, (_, index) => `l${index}`);
  const later = [...lines];
  for (const i of [5, 30, 55, 80]) later[i] = `${lines[i]}-x`;
  const result = unifiedDiff(lines.join('\n'), later.join('\n'), { maxHunks: 2 });
  assert.equal(result.truncated, true);
});
