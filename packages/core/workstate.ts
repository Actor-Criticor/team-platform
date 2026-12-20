/**
 * 工作副本跟踪：L1 草稿的唯一真相。
 * 每轮 refresh 扫盘 → 入库 CAS → 与 base/head 比对 → 得到待提交变更。
 * 监听走平台层（fs.watch 递归 + 防抖，失败退化为轮询）。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_IGNORE,
  describeFsError,
  hashFile,
  listFilesRecursive,
  statSafe,
  watchTree,
  type WatchHandle,
} from '../platform/file.ts';
import { normalizeRelPath, pathKey, resolveInside } from '../platform/path.ts';
import { createLogger, silentLogger } from './log.ts';
import type { CAS, Logger, Store } from '../protocol/contracts.ts';
import type { ChangeStatus, FileEntry, Manifest, WorkEntry } from '../protocol/types.ts';

export type ScanEntry = { path: string; hash: string; size: number; mode: string };

/** 一轮扫描留下的指纹，用于下一轮跳过"没变过"的文件，避免重复读盘哈希。 */
export type HashCacheEntry = { size: number; mtimeMs: number; hash: string };

/**
 * 扫描工作副本（跳过 .team 等内容仓库）。
 *
 * `hashCache` 是为了避免重复劳动：几千个文件的项目每轮全量哈希要好几秒。
 * 只有「大小或修改时间变了」的文件才重新哈希，其余复用上一轮的哈希。
 */
export function scanWorkingCopy(
  rootDir: string,
  hashCache?: Map<string, HashCacheEntry>,
): Map<string, ScanEntry> {
  const out = new Map<string, ScanEntry>();
  for (const file of listFilesRecursive(rootDir, { ignore: ['.team', '.git', 'node_modules'] })) {
    const rel = normalizeRelPath(file.rel);
    try {
      const key = pathKey(rel);
      const cached = hashCache?.get(key);
      if (cached !== undefined && cached.size === file.size && cached.mtimeMs === file.mtimeMs) {
        out.set(key, { path: rel, hash: cached.hash, size: file.size, mode: '100644' });
        continue;
      }
      const { hash, size } = hashFile(file.abs);
      hashCache?.set(key, { size, mtimeMs: file.mtimeMs, hash });
      out.set(key, { path: rel, hash, size, mode: '100644' });
    } catch (error) {
      // 单个文件读不了（被占用/权限）不中断整体扫描，只是这次看不到它
      createLogger('workstate').warn('扫描文件失败', { path: rel, error: describeFsError(error) });
    }
  }
  return out;
}

/** 基线持久化：默认放内存，守护进程用数据库实现。 */
export type BasePersistence = { load(): string | null; save(snapshotId: string | null): void };

export function memoryPersistence(initial: string | null = null): BasePersistence {
  let value: string | null = initial;
  return { load: () => value, save: (id) => (value = id) };
}

type TrackerOptions = {
  rootDir: string;
  projectId: string;
  store: Store;
  cas?: CAS;
  log?: Logger;
  persistence?: BasePersistence;
};

export class WorkstateTracker {
  readonly rootDir: string;
  readonly projectId: string;
  private store: Store;
  private cas: CAS | null;
  private log: Logger;
  private persistence: BasePersistence;
  private watch: WatchHandle | null = null;
  private lastScanAt = 0;
  /** 上一轮扫描的 (size, mtime) → hash，用来跳过没变过的文件。 */
  private readonly hashCache = new Map<string, HashCacheEntry>();

  constructor(options: TrackerOptions) {
    this.rootDir = options.rootDir;
    this.projectId = options.projectId;
    this.store = options.store;
    this.cas = options.cas ?? null;
    this.log = options.log ?? silentLogger();
    this.persistence = options.persistence ?? memoryPersistence();
  }

  get baseSnapshotId(): string | null {
    return this.persistence.load();
  }

  baseManifest(): Manifest | null {
    const id = this.baseSnapshotId;
    if (id === null) return null;
    return this.store.getSnapshot(this.projectId, id);
  }

  /** 同步成功或提交成功后设置基线。 */
  setBase(manifest: Manifest | null): void {
    this.persistence.save(manifest?.snapshotId ?? null);
    this.log.debug('base updated', { snapshotId: manifest?.snapshotId ?? null });
  }

  /** 扫盘并刷新 workstate，返回当前待提交变更。 */
  refresh(now = Date.now()): WorkEntry[] {
    const scan = scanWorkingCopy(this.rootDir, this.hashCache);
    const head = this.store.latestSnapshot(this.projectId);
    const base = this.baseManifest();
    const headMap = new Map<string, FileEntry>();
    const headPaths = new Map<string, string>();
    for (const relPath of Object.keys(head?.files ?? {})) {
      headMap.set(pathKey(relPath), head!.files[relPath]!);
      headPaths.set(pathKey(relPath), relPath);
    }
    const baseMap = new Map<string, FileEntry>();
    const basePaths = new Map<string, string>();
    for (const relPath of Object.keys(base?.files ?? {})) {
      baseMap.set(pathKey(relPath), base!.files[relPath]!);
      basePaths.set(pathKey(relPath), relPath);
    }

    const existing = new Map<string, WorkEntry>();
    for (const entry of this.store.getWorkstate(this.projectId)) {
      existing.set(pathKey(entry.path), entry);
    }

    const changed: WorkEntry[] = [];

    for (const [key, file] of scan) {
      const headEntry = headMap.get(key) ?? null;
      if (headEntry !== null && headEntry.hash === file.hash) {
        if (existing.has(key)) this.store.deleteWorkEntry(this.projectId, file.path);
        continue;
      }
      const baseEntry = baseMap.get(key) ?? null;
      const status: ChangeStatus = headEntry === null && baseEntry === null ? 'added' : 'modified';
      if (this.cas !== null && !this.cas.has(file.hash)) {
        try {
          this.cas.putFile(resolveInside(this.rootDir, file.path));
        } catch (error) {
          this.log.warn('内容入库失败', { path: file.path, error: describeFsError(error) });
          continue;
        }
      }
      const entry: WorkEntry = {
        path: file.path,
        hash: file.hash,
        size: file.size,
        baseHash: baseEntry?.hash ?? null,
        baseSize: baseEntry?.size ?? null,
        status,
        changedAt: now,
      };
      this.store.upsertWorkEntry(this.projectId, entry);
      changed.push(entry);
    }

    // 已消失的文件：与 head/base 比，主干或基线里有的才算删除变更
    const missing = new Map<string, string>();
    for (const key of headPaths.keys()) missing.set(key, headPaths.get(key)!);
    for (const key of basePaths.keys()) if (!missing.has(key)) missing.set(key, basePaths.get(key)!);
    for (const [key, entry] of existing) if (!missing.has(key)) missing.set(key, entry.path);

    for (const [key, relPath] of missing) {
      if (scan.has(key)) continue;
      const headEntry = headMap.get(key) ?? null;
      const baseEntry = baseMap.get(key) ?? null;
      // 只有"基线里有、主干里还有、本地没了"才算本地删除。
      //  - 主干有、基线没有、本地没有：是还没「更新仓库」的新文件，不算删除；
      //  - 主干和基线都没有：早就删了，不算变更；
      //  - 主干已删除（head 没有）而基线有：远端删除，本地也没了，两边一致，不算变更。
      // 否则收到别人的新快照后，待提交列表会凭空多出删除项，一提交就把队友刚合入的文件删掉。
      if (baseEntry === null || headEntry === null) {
        if (existing.has(key)) this.store.deleteWorkEntry(this.projectId, relPath);
        continue;
      }
      const deleted: WorkEntry = {
        path: relPath,
        hash: null,
        size: null,
        baseHash: baseEntry?.hash ?? null,
        baseSize: baseEntry?.size ?? null,
        status: 'deleted',
        changedAt: now,
      };
      this.store.upsertWorkEntry(this.projectId, deleted);
      changed.push(deleted);
    }

    this.lastScanAt = now;
    changed.sort((a, b) => (pathKey(a.path) < pathKey(b.path) ? -1 : 1));
    return changed;
  }

  changes(): WorkEntry[] {
    return this.store.getWorkstate(this.projectId);
  }

  /** 只保留指定路径（提交时勾选的子集）。 */
  changesFor(paths: string[]): WorkEntry[] {
    const wanted = new Set(paths.map((item) => pathKey(item)));
    return this.changes().filter((entry) => wanted.has(pathKey(entry.path)));
  }

  /** 开始监听。回调在工作副本变化后触发，已防抖。 */
  startWatching(onChange?: (entries: WorkEntry[]) => void): void {
    if (this.watch !== null) return;
    // 必须把 `.team/` 排除掉：refresh 会往 `.team/team.db` 写记录，若监听器把
    // 这些写入当成"用户改了文件"，就会自激循环把 CPU 打满（见 platform/file.ts 注释）。
    this.watch = watchTree(
      this.rootDir,
      () => {
        try {
          const entries = this.refresh();
          if (onChange) onChange(entries);
        } catch (error) {
          this.log.error('刷新工作副本失败', { error: describeFsError(error) });
        }
      },
      { ignore: DEFAULT_IGNORE },
    );
  }

  stopWatching(): void {
    if (this.watch !== null) this.watch.close();
    this.watch = null;
  }

  get lastScanTime(): number {
    return this.lastScanAt;
  }

  /** 取文件磁盘绝对路径（不校验业务语义，只防逃逸）。 */
  absPath(relPath: string): string {
    return resolveInside(this.rootDir, relPath);
  }

  /** 工作副本里是否存在某文件。 */
  existsFile(relPath: string): boolean {
    try {
      return statSafe(this.absPath(relPath)) !== null;
    } catch {
      return false;
    }
  }
}

/** 仅测试用：当前文件所在目录（避免测试里手写路径）。 */
export function currentDir(importMetaUrl: string): string {
  return path.dirname(fileURLToPath(importMetaUrl));
}
