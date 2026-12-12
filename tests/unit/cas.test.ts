import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, mkdirp, removeTree, writeFileAtomic } from '../../packages/platform/file.ts';
import { sha256Hex } from '../../packages/platform/encoding.ts';
import { ContentStore, canonicalManifestJson, openCas } from '../../packages/core/cas.ts';
import { silentLogger } from '../../packages/core/log.ts';
import type { Manifest } from '../../packages/protocol/types.ts';

const dirs: string[] = [];

function newCas(): { cas: ContentStore; dir: string } {
  const dir = makeTempDir('team-cas-');
  dirs.push(dir);
  mkdirp(dir);
  return { cas: openCas(dir, silentLogger()), dir };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) removeTree(dir);
});

const sample = (): Manifest => ({
  snapshotId: 'a'.repeat(64),
  parent: null,
  author: 'm_abcd1234',
  message: '快照',
  createdAt: 1,
  files: { 'code/a.py': { hash: 'b'.repeat(64), size: 3, mode: '100644' } },
});

test('put 按内容寻址，路径=哈希前两位/全哈希', () => {
  const { cas } = newCas();
  const hash = cas.put('hello');
  assert.equal(hash, sha256Hex('hello'));
  assert.equal(cas.has(hash), true);
  assert.ok(cas.path(hash).replaceAll('\\', '/').endsWith(`objects/${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}`));
  assert.equal(cas.get(hash).toString('utf8'), 'hello');
  assert.equal(cas.size(hash), 5);
});

test('同内容重复 put 不产生新对象', () => {
  const { cas } = newCas();
  const first = cas.put('同一份内容');
  const second = cas.put(Buffer.from('同一份内容'));
  assert.equal(first, second);
  assert.equal(cas.stats().objects, 1);
});

test('大文件分块写入后内容一致', () => {
  const { cas } = newCas();
  const big = Buffer.alloc(5 * 1024 * 1024 + 123, 9);
  const hash = cas.put(big);
  assert.equal(cas.get(hash).length, big.length);
  assert.equal(sha256Hex(cas.get(hash)), hash);
});

test('putFile 与 put 等价', () => {
  const { cas, dir } = newCas();
  const file = path.join(dir, 'x.txt');
  writeFileAtomic(file, '文件内容');
  const { hash, size } = cas.putFile(file);
  assert.equal(hash, sha256Hex('文件内容'));
  assert.equal(size, Buffer.byteLength('文件内容', 'utf8'));
});

test('缺失对象：has=false、get 抛中文错误', () => {
  const { cas } = newCas();
  const missing = 'f'.repeat(64);
  assert.equal(cas.has(missing), false);
  assert.equal(cas.size(missing), null);
  assert.throws(() => cas.get(missing), /不存在该内容/);
});

test('清单按内容寻址存取，往返保真', () => {
  const { cas } = newCas();
  const manifest = sample();
  const hash = cas.putManifest(manifest);
  assert.equal(hash, sha256Hex(canonicalManifestJson(manifest)));
  const back = cas.getManifest(hash);
  assert.equal(back?.author, 'm_abcd1234');
  assert.deepEqual(back?.files, manifest.files);
  assert.equal(cas.getManifest('e'.repeat(64)), null);
  // 清单与普通文件共用对象地址，才能通过同步通道传给别人
  assert.equal(cas.has(hash), true);
  assert.equal(cas.stats().objects, 1);
});

test('清单 JSON 与键顺序无关', () => {
  const a: Manifest = sample();
  const b: Manifest = { ...sample(), files: { 'code/a.py': { mode: '100644', size: 3, hash: 'b'.repeat(64) } } };
  assert.equal(canonicalManifestJson(a), canonicalManifestJson(b));
});

test('makeTempDir 建的目录互不相同（CAS 隔离）', () => {
  const one = newCas();
  const two = newCas();
  one.cas.put('x');
  assert.equal(two.cas.has(sha256Hex('x')), false);
});
