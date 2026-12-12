/**
 * 仓库位置（工作区内的子目录）与文件选择器目录列表的单元测试。
 *
 * 守的是：
 *  - 路径规范化：只允许工作区内相对路径，拒绝绝对路径 / `..` / 内部目录
 *  - sidecar 读写：默认工作区根；写入后读回一致
 *  - 目录列表：忽略 `.team/.git/node_modules`，目录在前，能回到上级
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { listRepoDir, listRepoFiles, normalizeSubdir, readRepoLocation, writeRepoLocation } from '../../apps/teamd/repo.ts';

function makeWorkspace(prefix = 'tp-repo-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('normalizeSubdir：合法相对路径通过，非法路径拒绝', () => {
  assert.deepEqual(normalizeSubdir(''), { ok: true, subdir: '' });
  assert.deepEqual(normalizeSubdir('.'), { ok: true, subdir: '' });
  assert.deepEqual(normalizeSubdir('repo'), { ok: true, subdir: 'repo' });
  assert.deepEqual(normalizeSubdir('a/b'), { ok: true, subdir: 'a/b' });
  assert.deepEqual(normalizeSubdir('./a\\b/'), { ok: true, subdir: 'a/b' });

  assert.equal(normalizeSubdir('..').ok, false);
  assert.equal(normalizeSubdir('a/../../b').ok, false);
  assert.equal(normalizeSubdir('C:\\work').ok, false);
  assert.equal(normalizeSubdir('/abs').ok, false);
  assert.equal(normalizeSubdir('.team/x').ok, false);
  assert.equal(normalizeSubdir('.git').ok, false);
});

test('默认仓库位置就是工作区根；写入后读回一致', () => {
  const workspace = makeWorkspace();
  try {
    const initial = readRepoLocation(workspace);
    assert.equal(initial.subdir, '');
    assert.equal(path.resolve(initial.root), path.resolve(workspace));

    const next = writeRepoLocation(workspace, 'repo');
    assert.equal(next.subdir, 'repo');
    assert.equal(path.resolve(next.root), path.resolve(workspace, 'repo'));
    assert.equal(fs.existsSync(path.join(workspace, 'repo')), true, '目录应被自动创建');

    const readBack = readRepoLocation(workspace);
    assert.equal(readBack.subdir, 'repo');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('损坏的 repo.json 退化为工作区根，不抛错', () => {
  const workspace = makeWorkspace();
  try {
    fs.mkdirSync(path.join(workspace, '.team'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.team', 'repo.json'), '{ not json', 'utf8');
    const location = readRepoLocation(workspace);
    assert.equal(location.subdir, '');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('listRepoDir：忽略内部目录、目录在前、能回到上级', () => {
  const root = makeWorkspace('tp-dir-');
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, '.team'), { recursive: true });
    fs.writeFileSync(path.join(root, 'a.txt'), 'aa', 'utf8');
    fs.writeFileSync(path.join(root, 'src', 'main.py'), 'print(1)', 'utf8');

    const top = listRepoDir(root, '');
    assert.equal(top.path, '');
    assert.equal(top.parent, null);
    assert.deepEqual(
      top.entries.map((entry) => `${entry.kind}:${entry.name}`),
      ['dir:src', 'file:a.txt'],
      '内部目录不应出现，且目录排前面',
    );

    const nested = listRepoDir(root, 'src');
    assert.equal(nested.path, 'src');
    assert.equal(nested.parent, '');
    assert.deepEqual(nested.entries.map((entry) => entry.name), ['main.py']);
    assert.equal(nested.entries[0]!.size, 'print(1)'.length);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listRepoDir 拒绝越界目录', () => {
  const root = makeWorkspace('tp-dir2-');
  try {
    assert.throws(() => listRepoDir(root, '..'));
    assert.throws(() => listRepoDir(root, '/etc'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listRepoFiles：递归列出整个文件夹的文件，忽略内部目录', () => {
  const root = makeWorkspace('tp-rec-');
  try {
    fs.mkdirSync(path.join(root, 'code', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(root, 'code', '.team'), { recursive: true });
    fs.writeFileSync(path.join(root, 'code', 'a.py'), 'a', 'utf8');
    fs.writeFileSync(path.join(root, 'code', 'sub', 'b.py'), 'b', 'utf8');
    fs.writeFileSync(path.join(root, 'code', '.team', 'x.db'), 'x', 'utf8');

    const result = listRepoFiles(root, 'code');
    assert.equal(result.total, 2);
    assert.deepEqual([...result.files].sort(), ['code/a.py', 'code/sub/b.py']);
    assert.equal(listRepoFiles(root, '').total, 2, '根目录递归也只算文件');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listRepoFiles：空文件夹返回空列表（空目录不进仓库）', () => {
  const root = makeWorkspace('tp-rec2-');
  try {
    fs.mkdirSync(path.join(root, 'empty'), { recursive: true });
    const result = listRepoFiles(root, 'empty');
    assert.deepEqual(result.files, []);
    assert.equal(result.total, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});