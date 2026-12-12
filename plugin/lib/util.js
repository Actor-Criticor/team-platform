/**
 * 插件侧的小工具：文件读写（原子）与 HTTP 转发。
 *
 * 为什么不用 team-platform 里的 `packages/platform/file.ts`：
 * 插件是独立包，按 DSH 的 bundle 契约被加载，**不能** import 主仓库的 TS 源
 * （那需要类型擦除之外的构建步骤）。这里用 30 行 Node API 自建一份，边界清晰。
 *
 * @module team-platform-plugin/util
 */
import fs from 'node:fs';
import path from 'node:path';

/** 同步判断路径是否存在（任何异常都当不存在）。 */
export function exists(target) {
  try {
    fs.accessSync(target);
    return true;
  } catch {
    return false;
  }
}

/** 递归建目录；已存在不报错。 */
export function mkdirp(target) {
  fs.mkdirSync(target, { recursive: true });
}

/** 读 JSON；不存在或坏掉返回 null（调用方一律按"没有"处理）。 */
export function readJsonSafe(target) {
  try {
    return JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch {
    return null;
  }
}

/** 原子写 JSON：先写临时文件再 rename，避免读到半个文件。 */
export function writeJsonAtomic(target, value) {
  mkdirp(path.dirname(target));
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, target);
}

/** 写空标记文件（幂等）。 */
export function touchFile(target) {
  mkdirp(path.dirname(target));
  fs.writeFileSync(target, '', 'utf8');
}

/** 删文件；不存在不报错。 */
export function removeFileSafe(target) {
  try {
    fs.unlinkSync(target);
  } catch {
    // 已经是"没有"的状态
  }
}

/** 追加一行到文本文件；已存在同样的行就跳过。 */
export function appendLineOnce(target, line) {
  let current = '';
  try {
    current = fs.readFileSync(target, 'utf8');
  } catch {
    current = '';
  }
  const lines = current.split(/\r?\n/);
  if (lines.includes(line)) return false;
  const prefix = current === '' || current.endsWith('\n') ? '' : '\n';
  fs.writeFileSync(target, `${current}${prefix}${line}\n`, 'utf8');
  return true;
}

/**
 * 追加一行到日志文件；超过 `maxBytes` 就清空重来（只保留最近的排障信息）。
 * 目录不存在会自动创建。失败一律静默——日志不能影响主流程。
 */
export function appendLine(target, line, maxBytes = 1024 * 1024) {
  try {
    mkdirp(path.dirname(target));
    try {
      if (fs.statSync(target).size > maxBytes) fs.writeFileSync(target, '', 'utf8');
    } catch {
      // 文件还不存在
    }
    fs.appendFileSync(target, `${line}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 读文件尾部若干行（排障用）。 */
export function readTailLines(target, limit = 20) {
  try {
    const text = fs.readFileSync(target, 'utf8');
    return text.split(/\r?\n/).filter((line) => line !== '').slice(-limit);
  } catch {
    return [];
  }
}

/** 带超时的 JSON 请求；HTTP 非 2xx 抛错，错误信息取响应里的 error 字段。 */
export async function requestJson(endpoint, pathname, options = {}) {
  const url = new URL(pathname, endpoint);
  const timeout = Math.max(1, Number(options.timeoutMs) || 1500);
  const init = {
    method: options.method ?? 'GET',
    signal: AbortSignal.timeout(timeout),
    headers: { accept: 'application/json' },
  };
  if (options.body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const response = await fetch(url, init);
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text === '' ? null : JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  if (!response.ok) {
    const message = parsed?.error ?? `HTTP ${response.status}`;
    const error = new Error(String(message));
    error.status = response.status;
    error.body = parsed;
    throw error;
  }
  return parsed;
}

/**
 * 探测某个 endpoint 是否是一个活着的 teamd。
 *
 * **必须用 `/api/health`**，不能用 `/api/status`：后者是给工作台看的一屏数据
 * （含变更清单），在几千文件的工作区上代价很高。拿它当每 2 秒一次的探活，
 * 会把 teamd 直接压死——这是之前"进程在跑但 HTTP 不响应、单核 100%"的根因。
 */
export async function probeTeamd(endpoint, timeoutMs = 900) {
  try {
    const health = await requestJson(endpoint, '/api/health', { timeoutMs });
    if (health === null || typeof health !== 'object') return null;
    return health;
  } catch {
    return null;
  }
}
