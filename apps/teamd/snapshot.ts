/**
 * 主干 → 工作副本落地器。
 *
 * 语义（务必保持）：
 *  - **本地修改永不覆盖**：本地 hash 与基线不同，说明用户改过，保留本地版本，提交时走三方合并/冲突。
 *  - **未修改的旧基线文件更新到最新**：只有本地 hash == 基线 hash 才写入新版本。
 *  - **新文件补到工作副本**：基线没有、主干有、本地没有 → 写出来。
 *  - 本地删除（基线有、主干还有、本地没有）默认保留删除意图；显式「更新仓库」才恢复。
 *  - 主干删除的文件，本地未修改（hash == 基线）时删除；本地改过则保留。
 *
 * @module teamd/snapshot
 */
import path from 'node:path';
import { exists, hashFile, mkdirp, removeFile, writeFileAtomic } from '../../packages/platform/file.ts';
import { resolveInside } from '../../packages/platform/path.ts';
import type { ContentStore } from '../../packages/core/cas.ts';
import type { SqliteStore } from '../../packages/core/store.ts';
import type { Logger } from '../../packages/protocol/contracts.ts';
import type { Manifest } from '../../packages/protocol/types.ts';

export type MaterializeDeps = {
  store: SqliteStore;
  cas: ContentStore;
  workspaceDir: string;
  projectId: string | null;
  log: Logger;
  /** 当前本地基线；用于判断"本地是否改过" */
  base?: Manifest | null;
  /** 是否恢复"本地删除但主干仍有"的文件（显式更新仓库 = true；自动落地 = false） */
  restoreDeleted?: boolean;
  /** 写出了文件后的回调（通常用于触发工作副本重扫） */
  onWritten?: () => void;
};

/**
 * 把主干最新快照安全地同步到工作副本。
 * @param deps 依赖
 * @returns 写出/更新的文件数（删除不计入）
 */
export function materializeSnapshot(deps: MaterializeDeps): number {
  const { store, cas, workspaceDir, projectId, log, base, restoreDeleted } = deps;
  if (projectId === null) return 0;
  const latest = store.latestSnapshot(projectId);
  if (latest === null) return 0;
  const restore = restoreDeleted !== false;
  let written = 0;
  let deleted = 0;
  let touched = false;

  const readBase = (relPath: string) => base?.files[relPath] ?? null;

  for (const relPath of Object.keys(latest.files)) {
    const entry = latest.files[relPath]!;
    let absolute: string;
    try {
      absolute = resolveInside(workspaceDir, relPath);
    } catch (error) {
      log.warn('跳过非法路径', { path: relPath, error: (error as Error).message });
      continue;
    }
    const baseEntry = readBase(relPath);
    let localHash: string | null = null;
    if (exists(absolute)) {
      try {
        localHash = hashFile(absolute).hash;
      } catch (error) {
        log.warn('读取本地文件失败，跳过同步', { path: relPath, error: (error as Error).message });
        continue;
      }
      if (localHash === entry.hash) continue;
      const unchangedSinceBase = baseEntry !== null && localHash === baseEntry.hash;
      if (!unchangedSinceBase) {
        // 本地改过、或基线里没有的本地新增文件：绝不覆盖
        continue;
      }
    } else if (baseEntry !== null && !restore) {
      // 本地删除（基线有、本地没有）：保留删除意图，等用户显式更新仓库再恢复
      continue;
    }
    try {
      const data = cas.get(entry.hash);
      mkdirp(path.dirname(absolute));
      writeFileAtomic(absolute, data);
      written += 1;
      touched = true;
    } catch (error) {
      log.warn('落地文件失败', { path: relPath, error: (error as Error).message });
    }
  }

  // 主干已删除的文件：只有本地内容仍等于基线（未被用户改过）才删除，改过就留给用户处理
  if (base !== undefined && base !== null) {
    for (const relPath of Object.keys(base.files)) {
      if (latest.files[relPath] !== undefined) continue;
      const baseEntry = base.files[relPath]!;
      let absolute: string;
      try {
        absolute = resolveInside(workspaceDir, relPath);
      } catch {
        continue;
      }
      if (!exists(absolute)) continue;
      try {
        if (hashFile(absolute).hash !== baseEntry.hash) continue;
        removeFile(absolute);
        deleted += 1;
        touched = true;
      } catch (error) {
        log.warn('删除旧文件失败', { path: relPath, error: (error as Error).message });
      }
    }
  }

  if (touched) deps.onWritten?.();
  if (deleted > 0) log.info('已按主干删除本地未修改的旧文件', { deleted });
  return written;
}
