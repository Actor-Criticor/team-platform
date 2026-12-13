/**
 * 解析"真正的 node 可执行文件"，并检查版本。
 *
 * 为什么不能直接用 process.execPath：
 *  - DSH 桌面版（Electron）里 process.execPath 是 electron.exe，拿它去跑 teamd 的 .ts 会失败
 *  - 用户机器上可能装了多个 Node，DSH 自身运行时不一定适合跑 team-platform
 *
 * 解析顺序：插件配置 nodePath → 环境变量 → PATH 里的 node → process.execPath
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** team-platform 需要的最低 Node 大版本（node:sqlite + 默认类型擦除）。 */
export const REQUIRED_NODE_MAJOR = 24;

/**
 * 找到可用的 node 可执行文件。
 * @param {{nodePath?: string}} [config]
 * @returns {string}
 */
export function resolveNodeBinary(config = {}) {
  if (typeof config.nodePath === 'string' && config.nodePath.trim() !== '') {
    return config.nodePath.trim();
  }
  const isElectron = Boolean(process.versions && process.versions.electron);
  if (!isElectron) return process.execPath;

  for (const key of ['DSH_NODE', 'NODE_BINARY', 'NODE_EXE']) {
    const value = process.env[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  try {
    const finder = process.platform === 'win32' ? 'where' : 'which';
    const result = spawnSync(finder, ['node'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    const found = String(result.stdout ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .find((line) => line.toLowerCase().endsWith('node.exe') || path.basename(line) === 'node');
    if (found !== undefined && fs.existsSync(found)) return found;
  } catch {
    // 忽略：退回下一次尝试
  }
  return 'node';
}

/**
 * 检查 Node 版本是否满足 team-platform 要求。
 * @param {string} binary
 * @returns {{ok: boolean, version: string, error?: string}}
 */
export function checkNodeVersion(binary) {
  try {
    const result = spawnSync(binary, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    const version = String(result.stdout ?? '').trim();
    const match = /^v(\d+)\.(\d+)\.(\d+)/.exec(version);
    if (match === null) {
      return {
        ok: false,
        version: version || String(result.stderr ?? ''),
        error: '无法运行 node，请确认已安装 Node.js ≥ 24',
      };
    }
    const major = Number(match[1]);
    if (major < REQUIRED_NODE_MAJOR) {
      return {
        ok: false,
        version,
        error:
          '需要 Node.js ≥ ' +
          REQUIRED_NODE_MAJOR +
          '（当前 ' +
          version +
          '）。team-platform 依赖 Node 24 的 node:sqlite 与 TypeScript 直接运行能力，请升级 Node 后重启 DSH。',
      };
    }
    return { ok: true, version };
  } catch (error) {
    return { ok: false, version: '', error: '无法运行 node：' + String(error?.message ?? error) };
  }
}
