import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffStat, humanAge, summarizeManifestChange, unifiedDiff } from '../../packages/core/diffstat.ts';
import { createManifest } from '../../packages/core/manifest.ts';
import type { FileEntry, Manifest } from '../../packages/protocol/types.ts';

test('相同内容增删为零', () => {
  assert.deepEqual(diffStat('a\nb\n', 'a\nb\n'), { add: 0, del: 0 });
});

test('新增行与删除行统计', () => {
  assert.deepEqual(diffStat('a\nb\n', 'a\nb\nc\n'), { add: 1, del: 0 });
  assert.deepEqual(diffStat('a\nb\nc\n', 'a\nc\n'), { add: 0, del: 1 });
  assert.deepEqual(diffStat('a\nb\n', 'a\nX\n'), { add: 1, del: 1 });
});

test('unified diff 带 @@ 头与 +/- 行', () => {
  const text = unifiedDiff('a\nb\nc\n', 'a\nB\nc\n');
  assert.match(text, /@@/);
  assert.match(text, /^-b/m);
  assert.match(text, /^\+B/m);
});

test('unified diff 无变化时为空串', () => {
  assert.equal(unifiedDiff('same\n', 'same\n'), '');
});

test('超长文件退化为行数提示', () => {
  const big = Array.from({ length: 4500 }, (_, i) => `${i}\n`).join('');
  const text = unifiedDiff(big, big + 'x\n');
  assert.match(text, /文件过大/);
});

test('humanAge 分档', () => {
  assert.match(humanAge(5_000), /秒/);
  assert.match(humanAge(5 * 60_000), /分钟/);
  assert.match(humanAge(3 * 3600_000), /小时/);
  assert.match(humanAge(2 * 86400_000), /天/);
  assert.equal(humanAge(-100), '1 秒');
});

function entry(text: string): FileEntry {
  return { hash: text.padEnd(64, '0').slice(0, 64), size: text.length, mode: '100644' };
}

test('提交摘要：新增/修改/删除文件与合计行数', () => {
  const a = entry('a');
  const b = entry('b');
  const from: Manifest = createManifest({
    parent: null,
    author: 'm_abcd1234',
    message: 'x',
    createdAt: 1,
    files: { 'old.txt': entry('old'), 'keep.txt': a },
  });
  const to: Manifest = createManifest({
    parent: from.snapshotId,
    author: 'm_abcd1234',
    message: 'y',
    createdAt: 2,
    files: { 'keep.txt': a, 'new.txt': b },
  });
  const texts = (hash: string): string | null => {
    if (hash === a.hash) return 'a\n';
    if (hash === b.hash) return 'b1\nb2\n';
    if (hash === entry('old').hash) return 'old\n';
    return null;
  };
  const summary = summarizeManifestChange(from, to, texts);
  assert.equal(summary.files.length, 2);
  const newFile = summary.files.find((item) => item.path === 'new.txt');
  assert.equal(newFile?.status, '新增');
  assert.equal(newFile?.add, 2);
  const removed = summary.files.find((item) => item.path === 'old.txt');
  assert.equal(removed?.status, '删除');
  assert.equal(removed?.del, 1);
  assert.match(summary.text, /合计 \+2\/-1/);
});

test('提交摘要：无变更时给固定文案', () => {
  const m = createManifest({ parent: null, author: 'm', message: 'x', createdAt: 1, files: {} });
  assert.equal(summarizeManifestChange(m, m, () => null).text, '无文件变更');
});
