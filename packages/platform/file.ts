/**
 * 文件系统唯一入口。除本目录外任何代码不得 import node:fs。
 * 所有写操作走原子写（临时文件 + rename）；被占用时重试。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const DEFAULT_IGNORE = ['.team', '.git', 'node_modules', '.team-data'];

export function homeDir(): string {
  return os.homedir();
}

/** 系统临时目录下的新空目录（调用方负责清理）。 */
export function makeTempDir(prefix = 'team-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 递归删除目录（测试与清场用）。 */
export function removeTree(target: string): void {
  fs.rmSync(target, { recursive: true, force: true });
}

export function exists(target: string): boolean {
  try {
    fs.accessSync(target);
    return true;
  } catch {
    return false;
  }
}

export type StatInfo = { size: number; mtimeMs: number; isFile: boolean; isDir: boolean };

export function statSafe(target: string): StatInfo | null {
  try {
    const info = fs.statSync(target);
    return { size: info.size, mtimeMs: info.mtimeMs, isFile: info.isFile(), isDir: info.isDirectory() };
  } catch {
    return null;
  }
}

export function mkdirp(target: string): void {
  fs.mkdirSync(target, { recursive: true });
}

export function readFileBuffer(target: string): Buffer {
  return fs.readFileSync(target);
}

export function readTextFile(target: string): string {
  return fs.readFileSync(target, 'utf8');
}

export function readJson<T = unknown>(target: string): T {
  return JSON.parse(fs.readFileSync(target, 'utf8')) as T;
}

/** 原子写：同目录临时文件 → rename。Windows 上 rename 覆盖偶发 EPERM，做重试。 */
export function writeFileAtomic(target: string, data: Buffer | string): void {
  mkdirp(path.dirname(target));
  const tmp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, data);
  withFileRetry(() => fs.renameSync(tmp, target), 6);
}

export function writeJsonAtomic(target: string, value: unknown): void {
  writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`);
}

export function appendLine(target: string, line: string): void {
  mkdirp(path.dirname(target));
  withFileRetry(() => fs.appendFileSync(target, `${line}\n`, 'utf8'), 4);
}

export function renameFile(from: string, to: string): void {
  mkdirp(path.dirname(to));
  withFileRetry(() => fs.renameSync(from, to), 6);
}

export function removeFile(target: string): void {
  withFileRetry(() => fs.rmSync(target, { force: true }), 4);
}

export function removeDir(target: string): void {
  fs.rmSync(target, { recursive: true, force: true });
}

export function copyFile(from: string, to: string): void {
  mkdirp(path.dirname(to));
  fs.copyFileSync(from, to);
}

export function readDirSafe(target: string): string[] {
  try {
    return fs.readdirSync(target);
  } catch {
    return [];
  }
}

export type ScannedFile = { rel: string; abs: string; size: number; mtimeMs: number };

/** 单层目录项（给文件选择器一类只读列表用）。 */
export type DirEntryInfo = { name: string; kind: 'dir' | 'file'; size: number | null };

/**
 * 列一层目录（不递归）。ignore 命中名字即跳过；符号链接不列。
 * @param dir 目录绝对路径
 * @param ignore 要跳过的名字集合（默认沿用 DEFAULT_IGNORE 语义由调用方决定）
 */
export function listDirEntries(dir: string, ignore: string[] = []): DirEntryInfo[] {
  const skip = new Set(ignore);
  const out: DirEntryInfo[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    if (entry.isDirectory()) {
      out.push({ name: entry.name, kind: 'dir', size: null });
      continue;
    }
    if (!entry.isFile()) continue;
    let size: number | null = null;
    try {
      size = fs.statSync(path.join(dir, entry.name)).size;
    } catch {
      size = null;
    }
    out.push({ name: entry.name, kind: 'file', size });
  }
  return out;
}

/** 递归列文件；ignore 命中任一路径段即跳过。 */
export function listFilesRecursive(root: string, options: { ignore?: string[] } = {}): ScannedFile[] {
  const ignore = new Set(options.ignore ?? DEFAULT_IGNORE);
  const out: ScannedFile[] = [];
  const walk = (dir: string, prefix: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (ignore.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs, rel);
        continue;
      }
      if (entry.isSymbolicLink()) continue;
      if (!entry.isFile()) continue;
      const info = fs.statSync(abs);
      out.push({ rel, abs, size: info.size, mtimeMs: info.mtimeMs });
    }
  };
  walk(root, '');
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return out;
}

/** 流式哈希，大文件不进内存。 */
export function hashFile(target: string): { hash: string; size: number } {
  const hash = createHash('sha256');
  const fd = fs.openSync(target, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      total += read;
      hash.update(buffer.subarray(0, read));
    }
    return { hash: hash.digest('hex'), size: total };
  } finally {
    fs.closeSync(fd);
  }
}

/** 分块拷贝到目标（目标为临时文件），返回字节数。 */
export function copyChunked(from: string, to: string, chunkSize = 1024 * 1024): number {
  mkdirp(path.dirname(to));
  const input = fs.openSync(from, 'r');
  const output = fs.openSync(to, 'w');
  try {
    const buffer = Buffer.allocUnsafe(chunkSize);
    let total = 0;
    for (;;) {
      const read = fs.readSync(input, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      fs.writeSync(output, buffer, 0, read);
      total += read;
    }
    return total;
  } finally {
    fs.closeSync(input);
    fs.closeSync(output);
  }
}

/** 磁盘剩余字节（用于容量告警与算力护栏）。 */
export function diskFreeBytes(target: string): number {
  try {
    const stats = fs.statfsSync(target);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return 0;
  }
}

export function diskTotalBytes(target: string): number {
  try {
    const stats = fs.statfsSync(target);
    return Number(stats.blocks) * Number(stats.bsize);
  } catch {
    return 0;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** 同步小睡：写路径需要保持同步语义时使用（不空转 CPU）。 */
export function sleepSync(ms: number): void {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(cell, 0, 0, Math.max(0, ms));
}

/** 文件被占用（Windows EPERM/EBUSY/ENOTEMPTY）时退避重试。 */
export function withFileRetry<T>(operation: () => T, attempts = 4, baseDelayMs = 40): T {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return operation();
    } catch (error: any) {
      lastError = error;
      const code = String(error?.code ?? '');
      const retriable = code === 'EPERM' || code === 'EBUSY' || code === 'ENOTEMPTY' || code === 'EACCES';
      if (!retriable || attempt === attempts - 1) break;
      sleepSync(baseDelayMs * (attempt + 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export type WatchHandle = { close(): void };

/**
 * 目录监听：优先递归 fs.watch，失败退化为轮询（慢但可用）。
 * 回调已防抖；具体语义由调用方决定。
 */
/**
 * 递归监听目录变化（防抖），fs.watch 不可用时退化为轮询。
 *
 * `ignore` 与 {listFilesRecursive} 语义一致：**命中任一路径段就忽略**。
 * 这一点是硬性要求——工作副本的 `.team/` 里放着数据库和对象库，而每次扫描都会
 * 往数据库写记录；如果监听器不忽略 `.team/`，就会形成
 * 「扫描 → 写库 → 触发监听 → 再扫描」的自激循环，CPU 打满、HTTP 不再响应。
 * 之前 teamd 卡死就是这么来的。
 */
export function watchTree(
  root: string,
  onChange: (changed: string[]) => void,
  options: { debounceMs?: number; pollMs?: number; ignore?: string[] } = {},
): WatchHandle {
  const debounceMs = options.debounceMs ?? 400;
  const pollMs = options.pollMs ?? 2000;
  const ignore = new Set(options.ignore ?? DEFAULT_IGNORE);
  let pending = new Set<string>();
  let timer: NodeJS.Timeout | null = null;
  let watcher: fs.FSWatcher | null = null;
  let poller: NodeJS.Timeout | null = null;

  /** 路径是否落在被忽略的目录里（按路径段判断，不按前缀字符串）。 */
  const isIgnored = (rel: string | null): boolean => {
    if (rel === null || rel === '') return false;
    const parts = String(rel).split(/[\\/]+/).filter((part) => part !== '');
    return parts.some((part) => ignore.has(part));
  };

  const flush = (): void => {
    timer = null;
    if (pending.size === 0) return;
    const changed = Array.from(pending);
    pending = new Set();
    onChange(changed);
  };

  const push = (name: string | null): void => {
    if (isIgnored(name)) return;
    pending.add(name ?? '');
    if (timer !== null) return;
    timer = setTimeout(flush, debounceMs);
    if (typeof timer.unref === 'function') timer.unref();
  };

  try {
    watcher = fs.watch(root, { recursive: true }, (_event, name) => push(name ? String(name) : null));
    watcher.on('error', () => {
      watcher?.close();
      watcher = null;
    });
  } catch {
    watcher = null;
    let signature = snapshotSignature(root, options.ignore ?? DEFAULT_IGNORE);
    poller = setInterval(() => {
      const next = snapshotSignature(root, options.ignore ?? DEFAULT_IGNORE);
      if (next === signature) return;
      signature = next;
      push(null);
    }, pollMs);
    if (typeof poller.unref === 'function') poller.unref();
  }

  return {
    close(): void {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      watcher?.close();
      watcher = null;
      if (poller !== null) clearInterval(poller);
      poller = null;
    },
  };
}

function snapshotSignature(root: string, ignore: string[] = DEFAULT_IGNORE): string {
  const files = listFilesRecursive(root, { ignore });
  const parts = files.map((file) => `${file.rel}:${file.size}:${Math.round(file.mtimeMs)}`);
  return createHash('sha1').update(parts.join('|')).digest('hex');
}

export function tempPathIn(dir: string, prefix = 'tmp'): string {
  return path.join(dir, `${prefix}-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
}

export async function readFileBufferAsync(target: string): Promise<Buffer> {
  return fsp.readFile(target);
}

/** 判断错误是否为「文件被占用」，用于给人可读提示。 */
export function isFileLockedError(error: unknown): boolean {
  const code = String((error as any)?.code ?? '');
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

/** 中文可读的错误说明。 */
export function describeFsError(error: unknown): string {
  if (isFileLockedError(error)) return '文件被占用，请先关闭该文件（例如 Word/Excel）后重试';
  const code = (error as any)?.code;
  if (code === 'ENOENT') return '文件不存在（可能已被删除或移动）';
  if (code === 'ENOSPC') return '磁盘空间不足';
  return error instanceof Error ? error.message : String(error);
}
