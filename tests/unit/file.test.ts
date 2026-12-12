import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  copyChunked,
  describeFsError,
  diskFreeBytes,
  exists,
  hashFile,
  listFilesRecursive,
  makeTempDir,
  mkdirp,
  readFileBuffer,
  readTextFile,
  removeTree,
  sleep,
  statSafe,
  watchTree,
  withFileRetry,
  writeFileAtomic,
} from '../../packages/platform/file.ts';
import { sha256Hex } from '../../packages/platform/encoding.ts';

const created: string[] = [];

function tempDir(): string {
  const dir = makeTempDir('team-file-');
  created.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of created.splice(0)) removeTree(dir);
});

test('原子写：内容与元信息正确，不残留临时文件', () => {
  const dir = tempDir();
  const file = path.join(dir, 'a.txt');
  writeFileAtomic(file, 'hello');
  assert.equal(readTextFile(file), 'hello');
  writeFileAtomic(file, Buffer.from('第二次'));
  assert.equal(readFileBuffer(file).toString('utf8'), '第二次');
  const leftovers = listFilesRecursive(dir).filter((item) => item.rel.includes('.tmp-'));
  assert.deepEqual(leftovers, []);
});

test('listFilesRecursive 跳过 ignore 目录并排序', () => {
  const dir = tempDir();
  mkdirp(path.join(dir, 'code'));
  mkdirp(path.join(dir, '.team'));
  writeFileAtomic(path.join(dir, 'code', 'a.py'), 'x');
  writeFileAtomic(path.join(dir, '.team', 'team.db'), 'y');
  writeFileAtomic(path.join(dir, 'b.txt'), 'z');
  const files = listFilesRecursive(dir).map((item) => item.rel);
  assert.deepEqual(files, ['b.txt', 'code/a.py']);
});

test('hashFile 与 sha256Hex 一致', () => {
  const dir = tempDir();
  const file = path.join(dir, 'a.txt');
  writeFileAtomic(file, 'abc');
  assert.equal(hashFile(file).hash, sha256Hex('abc'));
  assert.equal(hashFile(file).size, 3);
});

test('copyChunked 分块拷贝一致', () => {
  const dir = tempDir();
  const src = path.join(dir, 'big.bin');
  const dst = path.join(dir, 'copy.bin');
  writeFileAtomic(src, Buffer.alloc(3000, 7));
  const written = copyChunked(src, dst, 256);
  assert.equal(written, 3000);
  assert.equal(hashFile(dst).hash, hashFile(src).hash);
});

test('磁盘空间可读', () => {
  assert.ok(diskFreeBytes(process.cwd()) > 0);
});

test('statSafe 对不存在文件返回 null', () => {
  assert.equal(statSafe(path.join(tempDir(), 'nope.txt')), null);
});

test('withFileRetry 在瞬时错误后成功', () => {
  let attempts = 0;
  const value = withFileRetry(() => {
    attempts += 1;
    if (attempts < 3) {
      const error = new Error('locked') as Error & { code?: string };
      error.code = 'EPERM';
      throw error;
    }
    return 'ok';
  }, 5, 1);
  assert.equal(value, 'ok');
  assert.equal(attempts, 3);
});

test('文件被占用时给出中文提示', () => {
  const error = new Error('busy') as Error & { code?: string };
  error.code = 'EBUSY';
  assert.match(describeFsError(error), /被占用/);
});

test('watchTree 能在变化后回调（递归 + 防抖）', async () => {
  const dir = tempDir();
  writeFileAtomic(path.join(dir, 'a.txt'), '1');
  const hits: string[][] = [];
  const handle = watchTree(dir, (changed) => hits.push(changed), { debounceMs: 80, pollMs: 300 });
  await sleep(120);
  writeFileAtomic(path.join(dir, 'b.txt'), '2');
  const deadline = Date.now() + 4000;
  while (hits.length === 0 && Date.now() < deadline) await sleep(100);
  handle.close();
  assert.ok(hits.length > 0, '未收到文件变化回调');
  assert.equal(exists(path.join(dir, 'b.txt')), true);
});
