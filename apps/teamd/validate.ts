/**
 * 入参校验（纯函数）。
 *
 * 目的：**收紧接口**。所有会改状态或注入内容的入口都必须先过这里，
 * 不允许把 AI/前端传来的任意 JSON 直接塞进业务层。
 *
 * @module teamd/validate
 */

export class ValidationError extends Error {
  code: string;
  /** HTTP 层默认回 400；少数"已锁定/冲突"类错误可指定 409 等状态码。 */
  httpStatus: number;
  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

const IGNORED_SEGMENTS = new Set(['.team', '.git', 'node_modules', '.team-data']);

/** 必须是字符串；可选；超长拒绝。 */
export function requireString(
  value: unknown,
  field: string,
  options: { max?: number; min?: number; optional?: boolean; allowEmpty?: boolean } = {},
): string {
  const optional = options.optional === true;
  if (value === undefined || value === null) {
    if (optional) return '';
    throw new ValidationError('BAD_INPUT', `${field} 不能为空`);
  }
  if (typeof value !== 'string') throw new ValidationError('BAD_INPUT', `${field} 必须是字符串`);
  const text = value.trim();
  if (text === '' && options.allowEmpty !== true && optional !== true) {
    throw new ValidationError('BAD_INPUT', `${field} 不能为空`);
  }
  const min = options.min ?? 0;
  const max = options.max ?? 10_000;
  if (text.length < min) throw new ValidationError('BAD_INPUT', `${field} 至少 ${min} 个字符`);
  if (text.length > max) throw new ValidationError('BAD_INPUT', `${field} 不能超过 ${max} 个字符`);
  return text;
}

/** 枚举值。 */
export function requireEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new ValidationError('BAD_INPUT', `${field} 必须是 ${allowed.join(' / ')} 之一`);
  }
  return value as T;
}

/** 整数（可限范围）。 */
export function requireInt(
  value: unknown,
  field: string,
  options: { min?: number; max?: number; optional?: boolean; fallback?: number } = {},
): number {
  if (value === undefined || value === null) {
    if (options.optional === true) return options.fallback ?? 0;
    throw new ValidationError('BAD_INPUT', `${field} 不能为空`);
  }
  const num = Number(value);
  if (!Number.isFinite(num)) throw new ValidationError('BAD_INPUT', `${field} 必须是数字`);
  const int = Math.round(num);
  const min = options.min ?? Number.MIN_SAFE_INTEGER;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  if (int < min || int > max) throw new ValidationError('BAD_INPUT', `${field} 必须在 ${min}~${max} 之间`);
  return int;
}

/** 字符串数组（去重、限长、限个数）。 */
export function requireStringArray(
  value: unknown,
  field: string,
  options: { maxItems?: number; maxLength?: number } = {},
): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ValidationError('BAD_INPUT', `${field} 必须是数组`);
  const maxItems = options.maxItems ?? 500;
  const maxLength = options.maxLength ?? 512;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new ValidationError('BAD_INPUT', `${field} 的元素必须是字符串`);
    const text = item.trim();
    if (text === '') continue;
    if (text.length > maxLength) throw new ValidationError('BAD_INPUT', `${field} 的元素过长`);
    if (seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length > maxItems) throw new ValidationError('BAD_INPUT', `${field} 最多 ${maxItems} 项`);
  }
  return out;
}

/**
 * 仓库相对路径：拒绝绝对路径、`..`、内部目录（.team/.git/node_modules）。
 * 返回统一 `/` 分隔、无前导 `./` 的路径。
 */
export function requireRepoPath(value: unknown, field = 'path'): string {
  const raw = requireString(value, field, { max: 1024 });
  const unified = raw.replaceAll('\\', '/');
  if (unified.startsWith('/') || /^[a-zA-Z]:/.test(unified)) {
    throw new ValidationError('BAD_PATH', `${field} 必须是仓库内的相对路径`);
  }
  const parts = unified.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.some((part) => part === '..')) throw new ValidationError('BAD_PATH', `${field} 不能包含 ..`);
  if (parts.some((part) => IGNORED_SEGMENTS.has(part))) {
    throw new ValidationError('BAD_PATH', `${field} 不能指向 .team/.git/node_modules`);
  }
  const normalized = parts.join('/');
  if (normalized === '') throw new ValidationError('BAD_PATH', `${field} 不能为空`);
  return normalized;
}

/** 批量仓库路径（去重后逐个校验）。 */
export function requireRepoPaths(value: unknown, field = 'paths'): string[] {
  const raw = requireStringArray(value, field, { maxItems: 500 });
  return raw.map((item) => requireRepoPath(item, field));
}

/** 只允许这些键出现在对象里（防止 AI 乱塞字段）。 */
export function requireKnownKeys(value: unknown, allowed: readonly string[], where: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError('BAD_INPUT', `${where} 必须是对象`);
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (!allowed.includes(key)) throw new ValidationError('BAD_INPUT', `不允许的字段：${key}`);
  }
  return value as Record<string, unknown>;
}
