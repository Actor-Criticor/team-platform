import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decidePath, describeConflicts, mergeThreeWay, uniqueConflictPaths } from '../../packages/core/merge.ts';
import { createManifest } from '../../packages/core/manifest.ts';
import type { FileEntry, Manifest } from '../../packages/protocol/types.ts';

function entry(seed: string): FileEntry {
  return { hash: seed.repeat(64).slice(0, 64), size: 10, mode: '100644' };
}

function manifest(files: Record<string, FileEntry>): Manifest {
  return createManifest({ parent: null, author: 'm_abcd1234', message: 'x', createdAt: 1, files });
}

const meta = { author: 'm_abcd1234', message: '提交', createdAt: 2 };

test('情形一：只有我改 → 采纳 mine', () => {
  const result = mergeThreeWay(
    { base: manifest({ 'a.txt': entry('a') }), head: manifest({ 'a.txt': entry('a') }), mine: manifest({ 'a.txt': entry('b') }) },
    meta,
  );
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.manifest.files['a.txt']?.hash, entry('b').hash);
});

test('情形二：只有别人改 → 保留 head（不产生空提交）', () => {
  const result = mergeThreeWay(
    { base: manifest({ 'a.txt': entry('a') }), head: manifest({ 'a.txt': entry('b') }), mine: manifest({ 'a.txt': entry('a') }) },
    meta,
  );
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.manifest.files['a.txt']?.hash, entry('b').hash);
});

test('情形三：两边改成一样 → 无冲突', () => {
  const result = mergeThreeWay(
    { base: manifest({ 'a.txt': entry('a') }), head: manifest({ 'a.txt': entry('c') }), mine: manifest({ 'a.txt': entry('c') }) },
    meta,
  );
  assert.equal(result.ok, true);
});

test('情形四：三方各不相同 → 冲突上报，绝不静默', () => {
  const result = mergeThreeWay(
    { base: manifest({ 'a.txt': entry('a') }), head: manifest({ 'a.txt': entry('b') }), mine: manifest({ 'a.txt': entry('c') }) },
    meta,
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.conflicts.length, 1);
    assert.equal(result.conflicts[0].path, 'a.txt');
    assert.equal(result.conflicts[0].mine?.hash, entry('c').hash);
  }
});

test('情形五：同一路径我被删除、别人修改 → 冲突', () => {
  const result = mergeThreeWay(
    { base: manifest({ 'a.txt': entry('a') }), head: manifest({ 'a.txt': entry('b') }), mine: manifest({}) },
    meta,
  );
  assert.equal(result.ok, false);
});

test('新增文件互不干扰可自动合并', () => {
  const result = mergeThreeWay(
    {
      base: manifest({}),
      head: manifest({ 'a.txt': entry('a') }),
      mine: manifest({ 'a.txt': entry('a'), 'b.txt': entry('b') }),
    },
    meta,
  );
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(Object.keys(result.manifest.files).sort(), ['a.txt', 'b.txt']);
});

test('删除自己新增的文件不冲突', () => {
  const result = mergeThreeWay(
    { base: manifest({}), head: manifest({}), mine: manifest({}) },
    meta,
  );
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(result.manifest.files, {});
});

test('无基线时：同路径不同内容算冲突（防静默覆盖）', () => {
  const result = mergeThreeWay({ base: null, head: manifest({ 'a.txt': entry('b') }), mine: manifest({ 'a.txt': entry('c') }) }, meta);
  assert.equal(result.ok, false);
});

test('merge 结果的 parent 指向 head 快照', () => {
  const head = manifest({});
  const result = mergeThreeWay({ base: null, head, mine: manifest({ 'a.txt': entry('a') }) }, meta);
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.manifest.parent, head.snapshotId);
});

test('decidePath 五种动作', () => {
  assert.equal(decidePath(entry('a'), entry('a'), entry('a')).action, 'keep');
  assert.equal(decidePath(entry('a'), entry('a'), entry('b')).action, 'take-mine');
  assert.equal(decidePath(entry('a'), entry('b'), entry('a')).action, 'keep-head');
  assert.equal(decidePath(entry('a'), entry('a'), null).action, 'delete');
  assert.equal(decidePath(entry('a'), entry('b'), entry('c')).action, 'conflict');
});

test('冲突描述与去重路径', () => {
  const conflicts = [{ path: 'a.txt', base: null, head: null, mine: null }, { path: 'a.txt', base: null, head: null, mine: null }, { path: 'b.txt', base: null, head: null, mine: null }];
  assert.deepEqual(uniqueConflictPaths(conflicts), ['a.txt', 'b.txt']);
  assert.match(describeConflicts(conflicts), /a\.txt/);
});
