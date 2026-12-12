/**
 * Blob 传输：inventory（布隆过滤器压缩）+ 只传缺失块。
 * 大文件也走同一条通道，按哈希分块语义由 CAS 保证。
 */
import { sha256Hex } from '../platform/encoding.ts';
import { canonicalManifestJson } from '../core/cas.ts';
import type { CAS } from '../protocol/contracts.ts';
import type { Manifest } from '../protocol/types.ts';

export type BlobTransport = {
  putBlob(hash: string, data: Buffer): Promise<void>;
  getBlob(hash: string): Promise<Buffer | null>;
  hasBlobs(hashes: string[]): Promise<string[]>;
};

export type BlobSyncPlan = { toPush: string[]; toPull: string[] };

/** 本地已有 vs 远端已有 → 双向差集。 */
export function planBlobSync(localHashes: string[], remoteHashes: string[]): BlobSyncPlan {
  const local = new Set(localHashes);
  const remote = new Set(remoteHashes);
  const toPush = localHashes.filter((hash) => !remote.has(hash));
  const toPull = remoteHashes.filter((hash) => !local.has(hash));
  return { toPush: Array.from(new Set(toPush)), toPull: Array.from(new Set(toPull)) };
}

/** 布隆过滤器：inventory 只传一个位图，省带宽。 */
export function buildBloom(hashes: string[], bits = 8192): Uint8Array {
  const filter = new Uint8Array(Math.ceil(bits / 8));
  for (const hash of hashes) {
    for (const index of bloomPositions(hash, bits)) {
      filter[index >> 3] |= 1 << (index & 7);
    }
  }
  return filter;
}

export function bloomHas(filter: Uint8Array, hash: string, bits?: number): boolean {
  const size = bits ?? filter.length * 8;
  for (const index of bloomPositions(hash, size)) {
    if ((filter[index >> 3]! & (1 << (index & 7))) === 0) return false;
  }
  return true;
}

function bloomPositions(hash: string, bits: number): [number, number] {
  const a = parseInt(hash.slice(0, 8), 16) % bits;
  const b = parseInt(hash.slice(8, 16), 16) % bits;
  return [a, b];
}

/** 清单涉及的所有内容哈希（文件内容；清单自身哈希由 CAS.putManifest 给出）。 */
export function manifestHashes(manifest: Manifest): string[] {
  const out = new Set<string>();
  for (const relPath of Object.keys(manifest.files)) out.add(manifest.files[relPath]!.hash);
  return Array.from(out);
}

export class BlobSync {
  private cas: CAS;
  private transport: BlobTransport;

  constructor(options: { cas: CAS; transport: BlobTransport }) {
    this.cas = options.cas;
    this.transport = options.transport;
  }

  /** 只推远端缺的块。 */
  async push(hashes: string[]): Promise<{ pushed: number; skipped: number }> {
    const unique = Array.from(new Set(hashes));
    const want = unique.filter((hash) => this.cas.has(hash));
    const remoteHas = new Set(await this.transport.hasBlobs(want));
    let pushed = 0;
    for (const hash of want) {
      if (remoteHas.has(hash)) continue;
      await this.transport.putBlob(hash, this.cas.get(hash));
      pushed += 1;
    }
    return { pushed, skipped: want.length - pushed };
  }

  /** 只拉本地缺的块。 */
  async pull(hashes: string[]): Promise<{ pulled: number; failed: string[] }> {
    const missing = Array.from(new Set(hashes)).filter((hash) => !this.cas.has(hash));
    const failed: string[] = [];
    let pulled = 0;
    for (const hash of missing) {
      const data = await this.transport.getBlob(hash);
      if (data === null) {
        failed.push(hash);
        continue;
      }
      if (sha256Hex(data) !== hash) {
        failed.push(hash);
        continue;
      }
      this.cas.put(data);
      pulled += 1;
    }
    return { pulled, failed };
  }
}

/** 清单在通道上的哈希：与 CAS.putManifest 的算法一致（同一份序列化函数）。 */
export function manifestTransportHash(manifest: Manifest): string {
  return sha256Hex(canonicalManifestJson(manifest));
}
