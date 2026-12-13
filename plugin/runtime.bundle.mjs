/**
 * 打包前把 teamd 运行时复制进 plugin/runtime/，让插件包自包含。
 *
 * 用法：npm pack（package.json 里配了 prepack 自动执行）或 node runtime.bundle.mjs
 *
 * runtime/ 只放运行团队平台需要的最小目录：
 *   apps/teamd  —— 本机节点进程
 *   apps/web    —— 工作台页面（teamd 静态托管）
 *   packages/   —— 协议/核心/同步/算力等模块
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const ANCHOR = path.join(PLUGIN_DIR, 'package.json');
if (!fs.existsSync(ANCHOR)) throw new Error('请在 plugin/ 目录下运行');
const REPO_DIR = path.resolve(PLUGIN_DIR, '..');

const COPY_DIRS = ['apps', 'packages'];
const SKIP = new Set(['logs', '.logs', 'node_modules', 'dist', 'tests', 'docs']);

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(from, to);
    else fs.copyFileSync(from, to);
  }
}

const runtime = path.join(PLUGIN_DIR, 'runtime');
if (fs.existsSync(runtime)) fs.rmSync(runtime, { recursive: true, force: true });
for (const dir of COPY_DIRS) {
  const src = path.join(REPO_DIR, dir);
  if (!fs.existsSync(src)) throw new Error(`缺少源码目录：${dir}`);
  copyDir(src, path.join(runtime, dir));
}
console.log('runtime/ 已生成:', runtime);
