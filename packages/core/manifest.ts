/**
 * 快照清单：构造、封口、比对。
 * snapshotId = 清单内容哈希（不含 snapshotId 自身），保证同内容同 id。
 */
import { canonicalJson, sha256Hex } from '../platform/encoding.ts';
import { pathKey } from '../platform/path.ts';
import type { FileEntry, Manifest } from '../protocol/types.ts';

export const FILE_MODE_TEXT = '100644';
export const FILE_MODE_BINARY = '100755';

export function emptyManifest(author = 'system', message = 'init', createdAt = Date.now()): Manifest {
  return { snapshotId: null, parent: null, author, message, createdAt, files: {} };
}

export function normalizeFiles(files: Record<string, FileEntry>): Record<string, FileEntry> {
  const out: Record<string, FileEntry> = {};
  for (const relPath of Object.keys(files).sort()) {
    const entry = files[relPath]!;
    out[relPath] = { hash: entry.hash, size: entry.size, mode: entry.mode };
  }
  return out;
}

/**
 * 计算 snapshotId：只吃内容身份（父、作者、说明、文件），不吃 createdAt，
 * 同一内容重复提交会得到同一个 id —— 提交天然幂等。
 */
export function computeSnapshotId(manifest: Omit<Manifest, 'snapshotId'> & { snapshotId?: string | null }): string {
  const body = {
    parent: manifest.parent,
    author: manifest.author,
    message: manifest.message,
    files: normalizeFiles(manifest.files),
  };
  return sha256Hex(canonicalJson(body));
}

/** 封口：填 snapshotId。 */
export function sealManifest(manifest: Manifest): Manifest {
  const id = manifest.snapshotId ?? computeSnapshotId(manifest);
  return { ...manifest, snapshotId: id, files: normalizeFiles(manifest.files) };
}

export function createManifest(input: {
  parent: string | null;
  author: string;
  message: string;
  createdAt?: number;
  files: Record<string, FileEntry>;
}): Manifest {
  return sealManifest({
    snapshotId: null,
    parent: input.parent,
    author: input.author,
    message: input.message,
    createdAt: input.createdAt ?? Date.now(),
    files: input.files,
  });
}

/** 用 pathKey 建索引，大小写不敏感去重。 */
export function filesByKey(files: Record<string, FileEntry>): Map<string, { path: string; entry: FileEntry }> {
  const map = new Map<string, { path: string; entry: FileEntry }>();
  for (const relPath of Object.keys(files)) {
    map.set(pathKey(relPath), { path: relPath, entry: files[relPath]! });
  }
  return map;
}

export type ManifestDiff = {
  added: string[];
  removed: string[];
  changed: string[];
  same: string[];
};

export function diffManifests(from: Manifest | null, to: Manifest | null): ManifestDiff {
  const a = filesByKey(from?.files ?? {});
  const b = filesByKey(to?.files ?? {});
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  const same: string[] = [];
  for (const [key, item] of b) {
    const previous = a.get(key);
    if (previous === undefined) {
      added.push(item.path);
      continue;
    }
    if (previous.entry.hash !== item.entry.hash) changed.push(item.path);
    else same.push(item.path);
  }
  for (const [key, item] of a) {
    if (!b.has(key)) removed.push(item.path);
  }
  const sort = (list: string[]): string[] => list.sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  return { added: sort(added), removed: sort(removed), changed: sort(changed), same: sort(same) };
}

export function countFiles(manifest: Manifest | null): number {
  return manifest === null ? 0 : Object.keys(manifest.files).length;
}

export function totalBytes(manifest: Manifest | null): number {
  if (manifest === null) return 0;
  let sum = 0;
  for (const key of Object.keys(manifest.files)) sum += manifest.files[key]!.size;
  return sum;
}

/** 在清单基础上增删改（用于冲突裁决后重建主干）：结果是一份新的、已封口的快照。 */
export function applyFileChanges(
  base: Manifest,
  changes: { path: string; entry: FileEntry | null }[],
): Manifest {
  const files = filesByKey(base.files);
  for (const change of changes) {
    const key = pathKey(change.path);
    if (change.entry === null) files.delete(key);
    else files.set(key, { path: change.path, entry: change.entry });
  }
  const out: Record<string, FileEntry> = {};
  for (const item of files.values()) out[item.path] = item.entry;
  return sealManifest({
    snapshotId: null,
    parent: base.snapshotId,
    author: base.author,
    message: base.message,
    createdAt: Date.now(),
    files: normalizeFiles(out),
  });
}
