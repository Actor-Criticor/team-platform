import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, mkdirp, removeTree } from '../../packages/platform/file.ts';
import { sha256Hex } from '../../packages/platform/encoding.ts';
import { openCas } from '../../packages/core/cas.ts';
import type { ContentStore } from '../../packages/core/cas.ts';
import { createManifest } from '../../packages/core/manifest.ts';
import {
  BlobSync,
  bloomHas,
  buildBloom,
  manifestHashes,
  manifestTransportHash,
  planBlobSync,
} from '../../packages/sync/blob.ts';
import { silentLogger } from '../../packages/core/log.ts';
import type { Manifest } from '../../packages/protocol/types.ts';

const dirs: string[] = [];

function newCas(tag: string): ContentStore {
  const dir = makeTempDir(`team-blob-${tag}-`);
  dirs.push(dir);
  mkdirp(dir);
  return openCas(dir, silentLogger());
}

afterEach(() => {
  for (const dir of dirs.splice(0)) removeTree(dir);
});

/** 内存版 blob 中转（模拟 Hub）。 */
function memoryHub(): { store: Map<string, Buffer>; transport: { putBlob: (h: string, d: Buffer) => Promise<void>; getBlob: (h: string) => Promise<Buffer | null>; hasBlobs: (hs: string[]) => Promise<string[]> } } {
  const store = new Map<string, Buffer>();
  return {
    store,
    transport: {
      async putBlob(hash: string, data: Buffer) {
        store.set(hash, data);
      },
      async getBlob(hash: string) {
        return store.get(hash) ?? null;
      },
      async hasBlobs(hashes: string[]) {
        return hashes.filter((hash) => store.has(hash));
      },
    },
  };
}

test('planBlobSync：只推远端缺的、只拉本地缺的', () => {
  const plan = planBlobSync(['a', 'b'], ['b', 'c']);
  assert.deepEqual(plan.toPush, ['a']);
  assert.deepEqual(plan.toPull, ['c']);
});

test('布隆过滤器不误判已有项，能压缩清单', () => {
  const hashes = Array.from({ length: 500 }, (_, i) => sha256Hex(`item-${i}`));
  const filter = buildBloom(hashes);
  for (const hash of hashes) assert.equal(bloomHas(filter, hash), true);
  assert.ok(filter.length < hashes.length * 32, '布隆过滤器应比裸哈希列表小');
});

test('manifestHashes 去重文件哈希', () => {
  const same = sha256Hex('same');
  const manifest = createManifest({
    parent: null,
    author: 'm',
    message: 'x',
    createdAt: 1,
    files: {
      'a.txt': { hash: same, size: 4, mode: '100644' },
      'b.txt': { hash: same, size: 4, mode: '100644' },
      'c.txt': { hash: sha256Hex('c'), size: 1, mode: '100644' },
    },
  });
  assert.equal(manifestHashes(manifest).length, 2);
});

test('清单通道哈希与 CAS.putManifest 完全一致', () => {
  const cas = newCas('hash');
  const manifest: Manifest = createManifest({
    parent: null,
    author: 'm',
    message: 'x',
    createdAt: 1,
    files: { 'a.txt': { hash: sha256Hex('a'), size: 1, mode: '100644' } },
  });
  assert.equal(manifestTransportHash(manifest), cas.putManifest(manifest));
});

test('BlobSync.push 只推缺失块，pull 校验哈希后落库', async () => {
  const sender = newCas('send');
  const receiver = newCas('recv');
  const hub = memoryHub();
  const data = Buffer.from('共享的内容');
  const hash = sender.put(data);

  const pushResult = await new BlobSync({ cas: sender, transport: hub.transport }).push([hash, hash]);
  assert.equal(pushResult.pushed, 1);
  const again = await new BlobSync({ cas: sender, transport: hub.transport }).push([hash]);
  assert.equal(again.pushed, 0);
  assert.equal(again.skipped, 1);

  const pullResult = await new BlobSync({ cas: receiver, transport: hub.transport }).pull([hash]);
  assert.equal(pullResult.pulled, 1);
  assert.deepEqual(pullResult.failed, []);
  assert.equal(receiver.get(hash).toString('utf8'), '共享的内容');
});

test('pull 遇到缺失或内容不匹配的块记为失败，不污染本地 CAS', async () => {
  const receiver = newCas('recv2');
  const wrongHash = sha256Hex('想要的');
  const hub = memoryHub();
  hub.store.set(wrongHash, Buffer.from('不是这个内容'));
  const result = await new BlobSync({ cas: receiver, transport: hub.transport }).pull([wrongHash, sha256Hex('根本没有')]);
  assert.equal(result.pulled, 0);
  assert.equal(result.failed.length, 2);
  assert.equal(receiver.has(wrongHash), false);
});
