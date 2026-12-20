import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, removeTree, writeFileAtomic, mkdirp } from '../../packages/platform/file.ts';
import { sha256Hex } from '../../packages/platform/encoding.ts';
import { openStore } from '../../packages/core/store.ts';
import type { SqliteStore } from '../../packages/core/store.ts';
import { openCas } from '../../packages/core/cas.ts';
import type { ContentStore } from '../../packages/core/cas.ts';
import { createManifest } from '../../packages/core/manifest.ts';
import { WorkstateTracker, memoryPersistence, scanWorkingCopy } from '../../packages/core/workstate.ts';
import { silentLogger } from '../../packages/core/log.ts';
import type { Manifest } from '../../packages/protocol/types.ts';

type Ctx = { root: string; store: SqliteStore; cas: ContentStore; tracker: WorkstateTracker; dir: string };
const contexts: Ctx[] = [];

function setup(): Ctx {
  const dir = makeTempDir('team-ws-');
  const root = path.join(dir, 'work');
  mkdirp(root);
  const store = openStore(path.join(dir, 'team.db'));
  const cas = openCas(path.join(dir, 'objects'), silentLogger());
  const tracker = new WorkstateTracker({
    rootDir: root,
    projectId: 'p_abcd1234',
    store,
    cas,
    log: silentLogger(),
    persistence: memoryPersistence(),
  });
  const ctx = { root, store, cas, tracker, dir };
  contexts.push(ctx);
  return ctx;
}

afterEach(() => {
  for (const ctx of contexts.splice(0)) {
    ctx.tracker.stopWatching();
    try {
      ctx.store.close();
    } catch {
      // 已关闭
    }
    removeTree(ctx.dir);
  }
});

function commitInto(ctx: Ctx, relPath: string, text: string): Manifest {
  writeFileAtomic(path.join(ctx.root, relPath), text);
  const hash = ctx.cas.put(text);
  return createManifest({
    parent: null,
    author: 'm_abcd1234',
    message: '基线',
    createdAt: 1,
    files: { [relPath]: { hash, size: Buffer.byteLength(text, 'utf8'), mode: '100644' } },
  });
}

test('扫盘跳过 .team 与 .git', () => {
  const { root } = setup();
  mkdirp(path.join(root, '.team'));
  writeFileAtomic(path.join(root, '.team', 'team.db'), 'x');
  writeFileAtomic(path.join(root, 'a.txt'), 'a');
  const scan = scanWorkingCopy(root);
  assert.deepEqual([...scan.values()].map((item) => item.path), ['a.txt']);
});

test('空工作区无变更', () => {
  const { tracker } = setup();
  assert.deepEqual(tracker.refresh(), []);
  assert.deepEqual(tracker.changes(), []);
});

test('新文件识别为 added，并把内容存进 CAS', () => {
  const ctx = setup();
  writeFileAtomic(path.join(ctx.root, 'code/a.py'), 'print(1)\n');
  const changes = ctx.tracker.refresh();
  assert.equal(changes.length, 1);
  assert.equal(changes[0].status, 'added');
  assert.equal(changes[0].hash, sha256Hex('print(1)\n'));
  assert.equal(ctx.cas.has(changes[0].hash), true);
});

test('与主干一致的文件不算变更', () => {
  const ctx = setup();
  const manifest = commitInto(ctx, 'code/a.py', 'v1\n');
  ctx.store.putSnapshot('p_abcd1234', manifest);
  ctx.tracker.setBase(manifest);
  assert.deepEqual(ctx.tracker.refresh(), []);
});

test('改一行即 modified，base 指向旧版本', () => {
  const ctx = setup();
  const manifest = commitInto(ctx, 'code/a.py', 'v1\n');
  ctx.store.putSnapshot('p_abcd1234', manifest);
  ctx.tracker.setBase(manifest);
  writeFileAtomic(path.join(ctx.root, 'code/a.py'), 'v2\n');
  const changes = ctx.tracker.refresh();
  assert.equal(changes.length, 1);
  assert.equal(changes[0].status, 'modified');
  assert.equal(changes[0].baseHash, sha256Hex('v1\n'));
});

test('主干里有的文件被删掉 → deleted（hash 为 null）', () => {
  const ctx = setup();
  const manifest = commitInto(ctx, 'code/a.py', 'v1\n');
  ctx.store.putSnapshot('p_abcd1234', manifest);
  ctx.tracker.setBase(manifest);
  ctx.tracker.refresh();
  removeTree(path.join(ctx.root, 'code'));
  const changes = ctx.tracker.refresh();
  assert.equal(changes.length, 1);
  assert.equal(changes[0].status, 'deleted');
  assert.equal(changes[0].hash, null);
});

test('主干有、基线没有、本地还没落地的新文件不算删除', () => {
  const ctx = setup();
  const base = commitInto(ctx, 'code/a.py', 'v1\n');
  ctx.store.putSnapshot('p_abcd1234', base);
  ctx.tracker.setBase(base);
  ctx.tracker.refresh();
  const newHash = ctx.cas.put('new file\n');
  const head: Manifest = {
    ...base,
    snapshotId: 'b'.repeat(64),
    parent: base.snapshotId,
    files: {
      ...base.files,
      'code/new.py': { hash: newHash, size: 9, mode: '100644' },
    },
  };
  ctx.store.putSnapshot('p_abcd1234', head);

  // 还没点「更新仓库」：新文件不在工作副本里，但这不是用户删的，不能进待提交删除项
  assert.deepEqual(ctx.tracker.refresh(), []);
});

test('主干已删除且本地也没有的文件不算本地删除', () => {
  const ctx = setup();
  const base = commitInto(ctx, 'code/a.py', 'v1\n');
  ctx.store.putSnapshot('p_abcd1234', base);
  ctx.tracker.setBase(base);
  const head: Manifest = { ...base, snapshotId: 'c'.repeat(64), parent: base.snapshotId, files: {} };
  ctx.store.putSnapshot('p_abcd1234', head);
  removeTree(path.join(ctx.root, 'code'));
  assert.deepEqual(ctx.tracker.refresh(), []);
});

test('本地新增后又删掉 → 不残留变更', () => {
  const ctx = setup();
  writeFileAtomic(path.join(ctx.root, 'tmp.txt'), 'x');
  assert.equal(ctx.tracker.refresh().length, 1);
  removeTree(path.join(ctx.root, 'tmp.txt'));
  assert.deepEqual(ctx.tracker.refresh(), []);
  assert.deepEqual(ctx.tracker.changes(), []);
});

test('changesFor 只取指定路径（大小写不敏感）', () => {
  const ctx = setup();
  writeFileAtomic(path.join(ctx.root, 'Code/A.py'), 'a');
  writeFileAtomic(path.join(ctx.root, 'b.txt'), 'b');
  ctx.tracker.refresh();
  const subset = ctx.tracker.changesFor(['code/a.py']);
  assert.equal(subset.length, 1);
  assert.equal(subset[0].path, 'Code/A.py');
});

test('基线持久化：重建 tracker 后 base 仍在', () => {
  const ctx = setup();
  const manifest = commitInto(ctx, 'code/a.py', 'v1\n');
  ctx.store.putSnapshot('p_abcd1234', manifest);
  const persistence = memoryPersistence();
  const trackerA = new WorkstateTracker({
    rootDir: ctx.root,
    projectId: 'p_abcd1234',
    store: ctx.store,
    cas: ctx.cas,
    persistence,
  });
  trackerA.setBase(manifest);
  const trackerB = new WorkstateTracker({
    rootDir: ctx.root,
    projectId: 'p_abcd1234',
    store: ctx.store,
    cas: ctx.cas,
    persistence,
  });
  assert.equal(trackerB.baseSnapshotId, manifest.snapshotId);
  assert.deepEqual(trackerB.refresh(), []);
});

test('absPath 阻止越界读取', () => {
  const { tracker } = setup();
  assert.throws(() => tracker.absPath('../../etc/passwd'), /路径/);
  assert.equal(tracker.existsFile('nope.txt'), false);
});
