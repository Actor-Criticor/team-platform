/**
 * 路径规范化：跨平台唯一入口。
 * 内部一律用 posix 分隔符 + NFC 归一，落盘前再转成本机分隔符。
 * 禁止在 platform 之外直接碰 node:path 做语义判断。
 */
import path from 'node:path';

/** Windows 传统上限（含盘符与文件名），超过即提示。 */
export const MAX_PATH_LENGTH = 260;

/** Windows 保留设备名。 */
export const RESERVED_NAMES = [
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
];

/** 非法字符（Windows 全平台从严，避免跨平台搬文件时炸）。 */
const ILLEGAL_CHARS = /[<>:"|?*\u0000-\u001f]/;

/** 反斜杠统一成斜杠。 */
export function toPosix(input: string): string {
  return String(input).replaceAll('\\', '/');
}

/** 折叠重复分隔符与开头的 './'，保留 '..' 以便校验层拒绝。 */
function collapse(input: string): string {
  const parts: string[] = [];
  for (const raw of toPosix(input).split('/')) {
    if (raw === '' || raw === '.') continue;
    parts.push(raw);
  }
  return parts.join('/');
}

/** 项目内相对路径的规范形态：NFC + posix + 去冗余段。 */
export function normalizeRelPath(input: string): string {
  return collapse(String(input).normalize('NFC'));
}

/** 判断/去重用的 key：大小写不敏感（内部统一小写）。 */
export function pathKey(input: string): string {
  return normalizeRelPath(input).toLowerCase();
}

export type PathCheck = { ok: true; path: string } | { ok: false; reason: string };

/**
 * 校验项目内相对路径是否可安全落盘。
 * 覆盖：绝对路径、上级逃逸、非法字符、保留名、结尾点/空格、长度。
 */
export function validateRelPath(input: string, options: { maxLength?: number } = {}): PathCheck {
  const maxLength = options.maxLength ?? MAX_PATH_LENGTH;
  const raw = String(input ?? '');
  if (raw.trim() === '') return { ok: false, reason: '路径为空' };
  if (raw.includes('\u0000')) return { ok: false, reason: '路径含 NUL 字节' };
  if (/^[a-zA-Z]:/.test(raw) || raw.startsWith('/') || raw.startsWith('\\')) {
    return { ok: false, reason: '不允许绝对路径' };
  }
  const normalized = normalizeRelPath(raw);
  if (normalized === '') return { ok: false, reason: '路径为空' };
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (segment === '..') return { ok: false, reason: '路径不允许包含 ..' };
    if (ILLEGAL_CHARS.test(segment)) return { ok: false, reason: `路径含非法字符：${segment}` };
    if (/[. ]$/.test(segment)) return { ok: false, reason: '文件名不能以点或空格结尾' };
    if (isReservedName(segment)) return { ok: false, reason: `Windows 保留名：${segment}` };
    if (segment.length > 255) return { ok: false, reason: '单个文件名超过 255 字符' };
  }
  if (normalized.length > maxLength) {
    return { ok: false, reason: `路径长度 ${normalized.length} 超过上限 ${maxLength}` };
  }
  return { ok: true, path: normalized };
}

export function isReservedName(segment: string): boolean {
  const base = String(segment).split('.')[0]!.toUpperCase();
  return RESERVED_NAMES.includes(base);
}

/** 拼接相对路径（posix 形态）。 */
export function joinRel(...parts: string[]): string {
  return normalizeRelPath(parts.filter((p) => p !== '').join('/'));
}

export function parentDir(relPath: string): string {
  const normalized = normalizeRelPath(relPath);
  const index = normalized.lastIndexOf('/');
  return index < 0 ? '' : normalized.slice(0, index);
}

export function baseName(relPath: string): string {
  const normalized = normalizeRelPath(relPath);
  const index = normalized.lastIndexOf('/');
  return index < 0 ? normalized : normalized.slice(index + 1);
}

/** 小写扩展名（含点），无扩展名返回空串。 */
export function extName(relPath: string): string {
  const name = baseName(relPath);
  const index = name.lastIndexOf('.');
  return index <= 0 ? '' : name.slice(index).toLowerCase();
}

/** target 是否在 root 之下（含 root 自身）。 */
export function isUnderPath(root: string, target: string): boolean {
  const a = pathKey(path.resolve(String(root)));
  const b = pathKey(path.resolve(String(target)));
  if (a === b) return true;
  const prefix = a.endsWith('/') ? a : `${a}/`;
  return b.startsWith(prefix);
}

/**
 * 把项目内相对路径解析成绝对路径，并保证不脱离根目录。
 * 越界直接抛错——调用方不许 catch 后继续。
 */
export function resolveInside(root: string, relPath: string): string {
  const check = validateRelPath(relPath, { maxLength: 1000 });
  if (!check.ok) throw new PathError(check.reason, relPath);
  const absolute = path.resolve(String(root), check.path.split('/').join(path.sep));
  if (!isUnderPath(root, absolute)) throw new PathError('路径逃逸出根目录', relPath);
  return absolute;
}

/** 本机绝对路径的展示用长度问题（Windows 260 提示）。 */
export function pathLengthIssue(absolutePath: string, limit = MAX_PATH_LENGTH): string | null {
  const length = String(absolutePath).length;
  if (length <= limit) return null;
  return `路径长度 ${length} 超过 Windows 建议上限 ${limit}，部分程序可能打不开`;
}

/** 目录是否为某路径的祖先。 */
export function isAncestorDir(dirRel: string, fileRel: string): boolean {
  const dir = pathKey(dirRel);
  const file = pathKey(fileRel);
  return dir !== '' && (file === dir || file.startsWith(`${dir}/`));
}

/** 把文件路径映射到的「最具体负责人目录」。 */
export function matchLongestPrefix(dirs: string[], fileRel: string): string | null {
  let best: string | null = null;
  for (const dir of dirs) {
    if (isAncestorDir(dir, fileRel) || pathKey(dir) === '') {
      if (best === null || normalizeRelPath(dir).length > normalizeRelPath(best).length) best = dir;
    }
  }
  return best;
}

export class PathError extends Error {
  readonly relPath: string;

  constructor(message: string, relPath: string) {
    super(`${message}：${relPath}`);
    this.name = 'PathError';
    this.relPath = relPath;
  }
}
