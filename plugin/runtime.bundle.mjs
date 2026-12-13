/**
 * 打包前生成 plugin/runtime/（自包含运行时）。
 *
 * 除了复制 apps/ + packages/，还会把 .ts **预编译成 .js**：
 * Node 24 禁止对 node_modules 下的 .ts 做类型擦除
 * （ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING），而插件正是装在
 * profile/node_modules 里，所以 runtime 必须是纯 JS。
 *
 * 用法：npm pack（prepack 自动执行）或 node runtime.bundle.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(PLUGIN_DIR, '..');
const RUNTIME_DIR = path.join(PLUGIN_DIR, 'runtime');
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

/** 把源文件里的 .ts 说明符改成 .js（只为编译产物服务）。 */
function rewriteSpecifiers(code) {
  return code
    .replace(/(from\s+['"])(\.{1,2}\/[^'"]+)\.ts(['"])/g, '$1$2.js$3')
    .replace(/(import\s*\(\s*['"])(\.{1,2}\/[^'"]+)\.ts(['"]\s*\))/g, '$1$2.js$3')
    .replace(/(import\s+['"])(\.{1,2}\/[^'"]+)\.ts(['"])/g, '$1$2.js$3')
    .replace(/(export\s+[^;]*?from\s+['"])(\.{1,2}\/[^'"]+)\.ts(['"])/g, '$1$2.js$3');
}

/** 把 runtime 里所有 .ts 编译成同名 .js 并删掉 .ts。 */
function compileRuntime(dir) {
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      count += compileRuntime(full);
      continue;
    }
    if (!entry.name.endsWith('.ts')) continue;
    const source = fs.readFileSync(full, 'utf8');
    const stripped = stripTypeScriptTypes(source, { mode: 'strip' });
    const js = rewriteSpecifiers(stripped);
    fs.writeFileSync(full.replace(/\.ts$/, '.js'), js, 'utf8');
    fs.rmSync(full, { force: true });
    count += 1;
  }
  return count;
}

if (fs.existsSync(RUNTIME_DIR)) fs.rmSync(RUNTIME_DIR, { recursive: true, force: true });
for (const dir of COPY_DIRS) {
  const src = path.join(REPO_DIR, dir);
  if (!fs.existsSync(src)) throw new Error('缺少源码目录：' + dir);
  copyDir(src, path.join(RUNTIME_DIR, dir));
}
const compiled = compileRuntime(RUNTIME_DIR);
console.log('runtime/ 已生成（TS→JS 编译 ' + compiled + ' 个文件）:', RUNTIME_DIR);
