/**
 * 托管工作台前端（单页 HTML + 原生 ESM，无框架）。
 * 只允许白名单文件，避免路径穿越。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type http from 'node:http';
import { exists, readFileBuffer } from '../../packages/platform/file.ts';

const WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');

const WHITELIST: Record<string, string> = {
  'index.html': 'text/html; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'style.css': 'text/css; charset=utf-8',
};

/** 只允许白名单根文件与 lib/*.js（前端模块）。 */
function contentTypeOf(name: string): string | null {
  if (WHITELIST[name] !== undefined) return WHITELIST[name]!;
  if (/^lib\/[a-z0-9-]+\.js$/.test(name)) return 'text/javascript; charset=utf-8';
  return null;
}

export async function streamStatic(res: http.ServerResponse, name: string): Promise<void> {
  const type = contentTypeOf(name);
  if (type === undefined) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('404');
    return;
  }
  const file = path.join(WEB_DIR, name);
  if (!exists(file)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('前端文件缺失，请检查 apps/web/');
    return;
  }
  const data = readFileBuffer(file);
  res.writeHead(200, {
    'content-type': type,
    'content-length': data.length,
    'cache-control': 'no-cache',
  });
  res.end(data);
}

export function webDir(): string {
  return WEB_DIR;
}

export { WHITELIST };
