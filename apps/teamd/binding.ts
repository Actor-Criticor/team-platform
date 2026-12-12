/**
 * 项目 ↔ 工作区绑定。
 *
 * 设计要点：
 *  - 绑定落在 `<工作区>/.team/project.json`，**跟着项目目录走**：换机器、拷给队友、
 *    被同步，项目和目录的对应关系都自然带过去，不需要额外的全局注册表。
 *  - 这里只存"这个目录属于哪个项目"，不存"是否启用"。启用状态是终端/界面的偏好，
 *    由 DSH 插件侧的 `.team/enabled` 标记维护，两者不互相覆盖。
 *  - 读写都是原子的（writeJsonAtomic），并发写不会读到半个文件。
 *
 * @module teamd/binding
 */
import path from 'node:path';
import { exists, mkdirp, readJson, removeFile, writeJsonAtomic } from '../../packages/platform/file.ts';

/** 项目绑定内容。`name` 只是给人看的，判定一律用 `projectId`。 */
export type ProjectBinding = {
  /** 项目标识（p_ 前缀）。 */
  projectId: string;
  /** 项目显示名，仅用于界面展示与校验提示。 */
  name: string;
  /** 绑定写入时刻（Unix 毫秒）。 */
  createdAt: number;
};

/** 绑定文件的绝对路径：`<工作区>/.team/project.json`。 */
export function bindingPath(workspaceDir: string): string {
  return path.join(workspaceDir, '.team', 'project.json');
}

/**
 * 读取绑定；文件不存在、解析失败、字段非法一律返回 null。
 * 绑定是"增强信息"，坏掉不应该让 teamd 起不来。
 */
export function readBinding(workspaceDir: string): ProjectBinding | null {
  if (typeof workspaceDir !== 'string' || workspaceDir === '') return null;
  const file = bindingPath(workspaceDir);
  if (!exists(file)) return null;
  try {
    const raw = readJson<Partial<ProjectBinding>>(file);
    const projectId = typeof raw.projectId === 'string' ? raw.projectId.trim() : '';
    if (projectId === '') return null;
    return {
      projectId,
      name: typeof raw.name === 'string' ? raw.name : '',
      createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
    };
  } catch {
    return null;
  }
}

/** 写入绑定（原子替换）。 */
export function writeBinding(
  workspaceDir: string,
  binding: Omit<ProjectBinding, 'createdAt'> & { createdAt?: number },
): void {
  const file = bindingPath(workspaceDir);
  mkdirp(path.dirname(file));
  writeJsonAtomic(file, {
    projectId: binding.projectId,
    name: binding.name,
    createdAt: binding.createdAt ?? Date.now(),
  } satisfies ProjectBinding);
}

/** 删除绑定（目录被移出项目时用）。不存在的文件视为成功。 */
export function clearBinding(workspaceDir: string): void {
  const file = bindingPath(workspaceDir);
  if (exists(file)) removeFile(file);
}
