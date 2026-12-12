/**
 * 主干 → 工作副本的落地器。
 *
 * 语义（务必保持）：**只补缺失文件，绝不覆盖本地已有文件**。本地改动的最新状态永远优先，
 * 提交时再用基线三方合并去判定冲突。
 *
 * @module teamd/snapshot
 */
import path from 'node:path';
import { exists, mkdirp, writeFileAtomic } from '../../packages/platform/file.ts';
import { resolveInside } from '../../packages/platform/path.ts';
import type { ContentStore } from '../../packages/core/cas.ts';
import type { SqliteStore } from '../../packages/core/store.ts';
import type { Logger } from '../../packages/protocol/contracts.ts';

export type MaterializeDeps = {
  store: SqliteStore;
  cas: ContentStore;
  workspaceDir: string;
  projectId: string | null;
  log: Logger;
  /** 写出了文件后的回调（通常用于触发工作副本重扫） */
  onWritten?: () => void;
};

/**
 * 把主干最新快照里本地缺失的文件写出来。
 * @param deps 依赖
 * @returns 实际写入的文件数
 */
export function materializeSnapshot(deps: MaterializeDeps): number {
  const { store, cas, workspaceDir, projectId, log } = deps;
  if (projectId === null) return 0;
  const latest = store.latestSnapshot(projectId);
  if (latest === null) return 0;
  let written = 0;
  for (const relPath of Object.keys(latest.files)) {
    const entry = latest.files[relPath]!;
    let absolute: string;
    try {
      absolute = resolveInside(workspaceDir, relPath);
    } catch (error) {
      log.warn('跳过非法路径', { path: relPath, error: (error as Error).message });
      continue;
    }
    if (exists(absolute)) continue;
    try {
      const data = cas.get(entry.hash);
      mkdirp(path.dirname(absolute));
      writeFileAtomic(absolute, data);
      written += 1;
    } catch (error) {
      log.warn('落地文件失败', { path: relPath, error: (error as Error).message });
    }
  }
  if (written > 0) deps.onWritten?.();
  return written;
}
