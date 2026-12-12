import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LineMergeTooLargeError, lineMerge } from '../../packages/core/merge.ts';

test('两侧改不同区域 → 合并成功且两边都保留', () => {
  const base = 'a\nb\nc\nd\ne\n';
  const mine = 'A\nb\nc\nd\ne\n';
  const head = 'a\nb\nc\nd\nE\n';
  const result = lineMerge(base, mine, head);
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.text, 'A\nb\nc\nd\nE\n');
});

test('两侧改同一行 → 冲突计数，不产出半成品', () => {
  const result = lineMerge('a\nb\nc\n', 'a\nX\nc\n', 'a\nY\nc\n');
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.conflicts, 1);
});

test('两侧改成完全相同 → 不算冲突', () => {
  const result = lineMerge('a\nb\n', 'a\nX\n', 'a\nX\n');
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.text, 'a\nX\n');
});

test('一侧新增行、另一侧改远处行 → 都保留', () => {
  const base = '1\n2\n3\n4\n5\n';
  const mine = '1\n2\n3\n4\n5\n6\n';
  const head = '1\nHELLO\n3\n4\n5\n';
  const result = lineMerge(base, mine, head);
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.text, '1\nHELLO\n3\n4\n5\n6\n');
});

test('CRLF 行尾原样保留', () => {
  const result = lineMerge('a\r\nb\r\nc\r\n', 'A\r\nb\r\nc\r\n', 'a\r\nb\r\nc\r\nD\r\n');
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.text, 'A\r\nb\r\nc\r\nD\r\n');
});

test('两侧都改但互不影响的中文内容', () => {
  const base = '第一行\n第二行\n第三行\n';
  const mine = '第一行改\n第二行\n第三行\n';
  const head = '第一行\n第二行\n第三行改\n';
  const result = lineMerge(base, mine, head);
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.text, '第一行改\n第二行\n第三行改\n');
});

test('超长文本退化为冲突（不赌行级合并性能）', () => {
  const big = Array.from({ length: 4500 }, (_, i) => `line ${i}\n`).join('');
  const bigger = big + 'extra\n';
  const result = lineMerge(big, bigger, big + 'other\n');
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.conflicts, 1);
  assert.ok(new LineMergeTooLargeError().message.includes('行级合并上限'));
});
