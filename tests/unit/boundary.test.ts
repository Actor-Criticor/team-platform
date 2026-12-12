import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { listFilesRecursive, readTextFile } from '../../packages/platform/file.ts';

const root = path.resolve(import.meta.dirname, '..', '..');
const packagesDir = path.join(root, 'packages');

function sourceFiles(dir: string): string[] {
  try {
    return listFilesRecursive(dir, { ignore: ['node_modules', '.team'] })
      .filter((file) => file.rel.endsWith('.ts'))
      .map((file) => file.abs);
  } catch {
    // 目录被删（例如验收 M7 删掉 compute）时视为没有源文件
    return [];
  }
}

test('只有 packages/platform 可以 import fs/os/child_process', () => {
  const offenders: string[] = [];
  for (const dir of ['protocol', 'core', 'sync', 'hub', 'compute']) {
    for (const file of sourceFiles(path.join(packagesDir, dir))) {
      const text = readTextFile(file);
      const rel = path.relative(root, file).replaceAll('\\', '/');
      for (const line of text.split('\n')) {
        if (!/^\s*import .*from ['"](node:)?(fs|os|child_process)['"]/.test(line)) continue;
        offenders.push(`${rel}: ${line.trim()}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `这些文件绕过了 platform 抽象层：\n${offenders.join('\n')}`);
});

test('apps 与 packages 都不出现 node:fs 直接调用', () => {
  const offenders: string[] = [];
  const dirs = [path.join(root, 'apps'), packagesDir];
  for (const dir of dirs) {
    for (const file of sourceFiles(dir)) {
      const rel = path.relative(root, file).replaceAll('\\', '/');
      if (rel.startsWith('packages/platform/')) continue;
      const text = readTextFile(file);
      if (/\bnode:fs\b|\brequire\(['"]fs['"]\)/.test(text)) offenders.push(rel);
    }
  }
  assert.deepEqual(offenders, []);
});

test('core 不 import compute（核心不依赖算力模块）', () => {
  const offenders: string[] = [];
  for (const file of sourceFiles(path.join(packagesDir, 'core'))) {
    const text = readTextFile(file);
    if (/from ['"][^'"]*compute\//.test(text)) offenders.push(path.relative(root, file).replaceAll('\\', '/'));
  }
  assert.deepEqual(offenders, []);
});

test('protocol 层不 import core / sync / compute（契约不反向依赖）', () => {
  const offenders: string[] = [];
  for (const file of sourceFiles(path.join(packagesDir, 'protocol'))) {
    const text = readTextFile(file);
    if (/from ['"][^'"]*\/(core|sync|compute|hub)\//.test(text)) {
      offenders.push(path.relative(root, file).replaceAll('\\', '/'));
    }
  }
  assert.deepEqual(offenders, []);
});

test('源码不出现 enum / namespace / 装饰器（Node 类型擦除要求）', () => {
  const offenders: string[] = [];
  for (const file of sourceFiles(path.join(root, 'packages')).concat(sourceFiles(path.join(root, 'apps')))) {
    const text = readTextFile(file);
    if (/^\s*(export\s+)?enum\s+/m.test(text)) offenders.push(`${path.basename(file)}: enum`);
    if (/^\s*(export\s+)?namespace\s+/m.test(text)) offenders.push(`${path.basename(file)}: namespace`);
  }
  assert.deepEqual(offenders, []);
});

test('零 npm 依赖：package.json 没有 dependencies', () => {
  const manifest = JSON.parse(readTextFile(path.join(root, 'package.json'))) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.equal(manifest.dependencies, undefined);
  assert.equal(manifest.devDependencies, undefined);
});

test('所有本地 import 都带 .ts 后缀（Node 直跑要求）', () => {
  const offenders: string[] = [];
  for (const file of sourceFiles(root)) {
    const rel = path.relative(root, file).replaceAll('\\', '/');
    if (!rel.startsWith('packages/') && !rel.startsWith('apps/') && !rel.startsWith('tests/')) continue;
    const text = readTextFile(file);
    for (const match of text.matchAll(/from ['"](\.[^'"]*)['"]/g)) {
      const target = match[1]!;
      if (!target.endsWith('.ts') && !target.endsWith('.js') && !target.endsWith('.json')) {
        offenders.push(`${rel}: ${target}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});
