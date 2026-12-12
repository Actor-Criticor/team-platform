/**
 * 仓库本地位置（工作区内的子目录）。
 *
 * 背景：一个 DSH 工作区 = 一个团队项目，但**项目文件不一定就放在工作区根目录**。
 * 用户可能想让工作区里还放些别的东西（草稿、资料），只把 `repo/` 当仓库。
 *
 * 规则：
 *  - 位置记录在 `<工作区>/.team/repo.json`（和 project.json 一样跟着目录走）
 *  - `subdir` 只能是工作区内的相对路径；空字符串 = 工作区根目录
 *  - `.team/` 永远在工作区根，**不随仓库子目录移动**（绑定与对象库属于项目，不属于工作副本）
 *
 * @module teamd/repo
 */
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  DEFAULT_IGNORE,
  exists,
  listDirEntries,
  listFilesRecursive,
  mkdirp,
  readJson,
  writeJsonAtomic,
} from '../../packages/platform/file.ts';

export type RepoLocation = {
  /** 相对工作区的子目录；'' 表示工作区根 */
  subdir: string;
  /** 解析后的绝对路径 */
  root: string;
};

const FILE_NAME = 'repo.json';
/**
 * 仓库文件夹名 = 「仓库」+ projectId 派生的 8 位编码。
 * 同一项目所有成员算出来一样，邀请包里的 projectId 就够用，不需要额外同步。
 */
export function repoFolderName(projectId: string): string {
  const digest = createHash('sha256').update(projectId).digest('hex').slice(0, 8).toUpperCase();
  return `仓库${digest}`;
}

/** 平台要求的仓库位置（相对工作区的子目录）。 */
export function requiredRepoLocation(workspaceDir: string, projectId: string): RepoLocation {
  const subdir = repoFolderName(projectId);
  return { subdir, root: path.join(workspaceDir, subdir) };
}


function sidecarPath(workspaceDir: string): string {
  return path.join(workspaceDir, '.team', FILE_NAME);
}

/** 规范化用户输入的相对路径：统一分隔符、去掉开头的 ./ 与结尾 /；拒绝逃逸。 */
export function normalizeSubdir(raw: string): { ok: true; subdir: string } | { ok: false; reason: string } {
  const text = String(raw ?? '').trim().replaceAll('\\', '/');
  if (text === '' || text === '.' || text === './') return { ok: true, subdir: '' };
  if (path.isAbsolute(text) || /^[a-zA-Z]:/.test(text)) {
    return { ok: false, reason: '请填工作区内的相对路径，不要填绝对路径' };
  }
  const parts = text.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.some((part) => part === '..')) return { ok: false, reason: '路径不能包含 ..' };
  if (parts.length === 0) return { ok: true, subdir: '' };
  const subdir = parts.join('/');
  // 内部目录不允许当仓库根
  if (parts.some((part) => DEFAULT_IGNORE.includes(part))) {
    return { ok: false, reason: `.team / .git / node_modules 不能作为仓库目录` };
  }
  return { ok: true, subdir };
}

/** 读当前仓库位置；文件不存在按"工作区根"处理。 */
export function readRepoLocation(workspaceDir: string): RepoLocation {
  const file = sidecarPath(workspaceDir);
  let subdir = '';
  if (exists(file)) {
    try {
      const raw = readJson<{ subdir?: unknown }>(file);
      const normalized = normalizeSubdir(typeof raw.subdir === 'string' ? raw.subdir : '');
      subdir = normalized.ok ? normalized.subdir : '';
    } catch {
      subdir = '';
    }
  }
  return { subdir, root: subdir === '' ? workspaceDir : path.join(workspaceDir, subdir) };
}

/** 写仓库位置（目录不存在会自动建）。 */
export function writeRepoLocation(workspaceDir: string, subdir: string): RepoLocation {
  const normalized = normalizeSubdir(subdir);
  if (!normalized.ok) throw new Error(normalized.reason);
  const root = normalized.subdir === '' ? workspaceDir : path.join(workspaceDir, normalized.subdir);
  const rel = path.relative(workspaceDir, root);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('仓库目录必须位于工作区内');
  mkdirp(path.dirname(sidecarPath(workspaceDir)));
  mkdirp(root);
  writeJsonAtomic(sidecarPath(workspaceDir), { subdir: normalized.subdir, updatedAt: Date.now() });
  return { subdir: normalized.subdir, root };
}

/** 目录项（文件选择器用）。 */
export type DirEntry = {
  name: string;
  /** 相对仓库根的路径，统一 `/` 分隔 */
  path: string;
  kind: 'dir' | 'file';
  size: number | null;
};

/**
 * 列出仓库内某个目录的内容（文件选择器用）。
 * 忽略 `.team/.git/node_modules`；目录在前、文件在后，按名字排序。
 * @param repoRoot 仓库根绝对路径
 * @param relDir 相对仓库根的目录，'' 为根
 * @param limit 最多返回多少项（防止几万文件把界面撑爆）
 */
export function listRepoDir(repoRoot: string, relDir: string, limit = 300): {
  path: string;
  parent: string | null;
  entries: DirEntry[];
  truncated: boolean;
} {
  const normalized = normalizeSubdir(relDir);
  if (!normalized.ok) throw new Error(normalized.reason);
  const dir = normalized.subdir === '' ? repoRoot : path.join(repoRoot, normalized.subdir);
  const rel = path.relative(repoRoot, dir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('目录不在仓库内');
  const entries: DirEntry[] = [];
  for (const entry of listDirEntries(dir, DEFAULT_IGNORE)) {
    const relPath = normalized.subdir === '' ? entry.name : `${normalized.subdir}/${entry.name}`;
    entries.push({
      name: entry.name,
      path: relPath,
      kind: entry.kind,
      size: entry.kind === 'file' ? entry.size : null,
    });
  }
  entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1));
  const truncated = entries.length > limit;
  return {
    path: normalized.subdir,
    parent: normalized.subdir === '' ? null : (path.posix.dirname(normalized.subdir) === '.' ? '' : path.posix.dirname(normalized.subdir)),
    entries: entries.slice(0, limit),
    truncated,
  };
}

/**
 * 递归列出某个目录下的所有文件（提交"整个文件夹"用）。
 * 空目录没有文件可提交：仓库不记录空目录，这是所有版本控制系统的共同约束。
 */
export function listRepoFiles(
  repoRoot: string,
  relDir: string,
  limit = 2000,
): { path: string; files: string[]; total: number; truncated: boolean } {
  const normalized = normalizeSubdir(relDir);
  if (!normalized.ok) throw new Error(normalized.reason);
  const dir = normalized.subdir === '' ? repoRoot : path.join(repoRoot, normalized.subdir);
  const rel = path.relative(repoRoot, dir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('目录不在仓库内');
  const scanned = listFilesRecursive(dir, { ignore: [...DEFAULT_IGNORE] });
  const prefix = normalized.subdir === '' ? '' : `${normalized.subdir}/`;
  const files = scanned.map((item) => `${prefix}${item.rel}`);
  return {
    path: normalized.subdir,
    files: files.slice(0, limit),
    total: files.length,
    truncated: files.length > limit,
  };
}
