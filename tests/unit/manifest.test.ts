import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyFileChanges,
  computeSnapshotId,
  countFiles,
  createManifest,
  diffManifests,
  emptyManifest,
  filesByKey,
  sealManifest,
  totalBytes,
} from '../../packages/core/manifest.ts';
import type { FileEntry, Manifest } from '../../packages/protocol/types.ts';

function entry(seed: string, size = 10): FileEntry {
  return { hash: seed.repeat(64).slice(0, 64), size, mode: '100644' };
}

function manifest(files: Record<string, FileEntry>, createdAt = 1000): Manifest {
  return createManifest({ parent: null, author: 'm_abcd1234', message: 'x', createdAt, files });
}

test('snapshotId 只由内容决定，与 createdAt 无关', () => {
  const a = manifest({ 'a.txt': entry('a') }, 1);
  const b = manifest({ 'a.txt': entry('a') }, 999);
  assert.equal(a.snapshotId, b.snapshotId);
  const c = manifest({ 'a.txt': entry('b') }, 1);
  assert.notEqual(a.snapshotId, c.snapshotId);
});

test('空清单可封口且幂等', () => {
  const empty = sealManifest(emptyManifest('m_abcd1234', 'init', 5));
  assert.ok(empty.snapshotId !== null);
  assert.equal(computeSnapshotId(empty), empty.snapshotId);
  assert.equal(countFiles(empty), 0);
});

test('文件字节合计', () => {
  const m = manifest({ 'a.txt': entry('a', 3), 'b.txt': entry('b', 4) });
  assert.equal(totalBytes(m), 7);
  assert.equal(countFiles(m), 2);
});

test('清单差异：增删改与未变', () => {
  const from = manifest({ 'a.txt': entry('a'), 'b.txt': entry('b'), 'c.txt': entry('c') });
  const to = manifest({ 'a.txt': entry('a'), 'b.txt': entry('d'), 'd.txt': entry('d') });
  const diff = diffManifests(from, to);
  assert.deepEqual(diff.added, ['d.txt']);
  assert.deepEqual(diff.removed, ['c.txt']);
  assert.deepEqual(diff.changed, ['b.txt']);
  assert.deepEqual(diff.same, ['a.txt']);
});

test('清单差异对 null 基线：全部算新增', () => {
  const diff = diffManifests(null, manifest({ 'a.txt': entry('a') }));
  assert.deepEqual(diff.added, ['a.txt']);
  assert.deepEqual(diff.removed, []);
});

test('filesByKey 大小写不敏感去重', () => {
  const map = filesByKey({ 'Code/A.py': entry('a'), 'code/a.py': entry('b') });
  assert.equal(map.size, 1);
  assert.equal(map.get('code/a.py')?.entry.hash, entry('b').hash);
});

test('applyFileChanges 增删改后重算 snapshotId', () => {
  const base = manifest({ 'a.txt': entry('a'), 'b.txt': entry('b') });
  const next = applyFileChanges(base, [
    { path: 'a.txt', entry: entry('c') },
    { path: 'b.txt', entry: null },
    { path: 'c.txt', entry: entry('d') },
  ]);
  assert.equal(next.files['a.txt']?.hash, entry('c').hash);
  assert.equal(next.files['b.txt'], undefined);
  assert.equal(next.files['c.txt']?.hash, entry('d').hash);
  assert.equal(next.parent, base.snapshotId);
  assert.notEqual(next.snapshotId, base.snapshotId);
});
