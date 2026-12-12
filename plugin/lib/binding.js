/**
 * 工作区 ↔ 项目的绑定判定。
 *
 * 这是整个插件最重要的一个判断点：**一个会话要不要带团队能力，只看它所在的
 * 目录**。目录是 DSH 工作区，工作区里有没有 `.team/` 的两个标记文件，决定了
 * 这个目录是不是"团队项目目录"。
 *
 * 两个标记文件，各由一方独占，互不覆盖：
 *
 *  - `<dir>/.team/project.json` —— **teamd 写**。项目身份（projectId / name）。
 *  - `<dir>/.team/enabled`      —— **插件写**。二级开关：这个工作区要不要接入平台。
 *
 * 之所以拆成两个文件而不是一个：创建项目（teamd）和开关平台（插件）是两件
 * 事，落在两个文件上就永远不会互相读改写踩掉对方。
 *
 * @module team-platform-plugin/binding
 */
import path from 'node:path';
import { appendLineOnce, exists, readJsonSafe, removeFileSafe, touchFile } from './util.js';

/** `.team` 目录名（与 team-platform 主仓库的约定一致）。 */
export const TEAM_DIR_NAME = '.team';

/** 绑定文件路径。 */
export function projectBindingPath(workspaceDir) {
  return path.join(workspaceDir, TEAM_DIR_NAME, 'project.json');
}

/** 二级开关标记路径。 */
export function enabledMarkerPath(workspaceDir) {
  return path.join(workspaceDir, TEAM_DIR_NAME, 'enabled');
}

/**
 * 读取项目绑定；没有或坏掉返回 null。
 * @returns {{projectId: string, name: string} | null}
 */
export function readProjectBinding(workspaceDir) {
  if (typeof workspaceDir !== 'string' || workspaceDir === '') return null;
  const raw = readJsonSafe(projectBindingPath(workspaceDir));
  if (raw === null || typeof raw !== 'object') return null;
  const projectId = typeof raw.projectId === 'string' ? raw.projectId.trim() : '';
  if (projectId === '') return null;
  return { projectId, name: typeof raw.name === 'string' ? raw.name : '' };
}

/** 二级开关是否打开（看标记文件，不看项目绑定）。 */
export function isWorkspaceEnabled(workspaceDir) {
  if (typeof workspaceDir !== 'string' || workspaceDir === '') return false;
  return exists(enabledMarkerPath(workspaceDir));
}

/** 打开二级开关。 */
export function enableWorkspace(workspaceDir) {
  touchFile(enabledMarkerPath(workspaceDir));
  ensureIgnored(workspaceDir);
}

/** 关闭二级开关。 */
export function disableWorkspace(workspaceDir) {
  removeFileSafe(enabledMarkerPath(workspaceDir));
}

/**
 * 这个目录是否应该给会话接入团队能力：
 * 开关打开 **且** 已经绑定项目。只开了开关但还没建项目时，session 不该注入
 * 一张空身份卡（会误导模型），面板里会提示"去工作台建项目"。
 */
export function workspaceIsActive(workspaceDir) {
  return isWorkspaceEnabled(workspaceDir) && readProjectBinding(workspaceDir) !== null;
}

/**
 * 确保 `.team/` 不会被提交进项目的 git 仓库。
 * 项目目录往往是 git 仓库，而 `.team/` 里是本机的数据库和内容块，绝不能提交。
 * 只在目录本身是 git 仓库（存在 .git）时才动，不会凭空造 `.gitignore`。
 */
export function ensureIgnored(workspaceDir) {
  if (!exists(path.join(workspaceDir, '.git'))) return false;
  return appendLineOnce(path.join(workspaceDir, '.gitignore'), `${TEAM_DIR_NAME}/`);
}

/**
 * 找会话工作目录所属的 DSH 工作区路径。
 *
 * 规则：**精确匹配优先，其次回退到最近注册祖先**。回退是必要的——用户在
 * 工作区子目录里开会话是常见操作（比如 `项目/论文/`），DSH 自己把这种会话
 * 归到最近的工作区下（工作区树），这里保持同一套语义。
 *
 * @param cwd 会话的工作目录（绝对路径，可能是工作区的子目录）
 * @param workspacePaths 所有已注册工作区的规范路径
 * @returns 命中的工作区路径，或 null
 */
export function matchWorkspace(cwd, workspacePaths) {
  if (typeof cwd !== 'string' || cwd === '') return null;
  const normalize = (value) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const target = normalize(cwd);
  const candidates = (workspacePaths ?? []).filter((item) => typeof item === 'string' && item !== '');
  if (candidates.length === 0) return null;

  // 精确匹配
  for (const candidate of candidates) {
    if (normalize(candidate) === target) return candidate;
  }
  // 最近的祖先：路径前缀最长者
  let best = null;
  let bestLength = -1;
  for (const candidate of candidates) {
    const prefix = `${normalize(candidate)}${path.sep}`;
    if (target.startsWith(prefix) && prefix.length > bestLength) {
      best = candidate;
      bestLength = prefix.length;
    }
  }
  return best;
}
