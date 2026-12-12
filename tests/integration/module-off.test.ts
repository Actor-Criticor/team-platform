import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  listFilesRecursive,
  makeTempDir,
  mkdirp,
  readFileBuffer,
  readTextFile,
  removeTree,
  writeFileAtomic,
} from '../../packages/platform/file.ts';
import { spawnProcess } from '../../packages/platform/process.ts';
import { addNode, createCluster, httpJson } from './support.ts';
import type { Cluster } from './support.ts';

const clusters: Cluster[] = [];
const temps: string[] = [];

afterEach(async () => {
  for (const cluster of clusters.splice(0)) await cluster.stop();
  for (const dir of temps.splice(0)) removeTree(dir);
});

const root = path.resolve(import.meta.dirname, '..', '..');

test('算力关闭时：/api/compute/* 返回 404，且没有任何算力工具注册', async () => {
  const cluster = await createCluster('module-off');
  clusters.push(cluster);
  const node = await addNode(cluster, '甲', { computeEnabled: false });
  await httpJson(node.url, 'POST', '/api/projects', { name: '无关算力' });

  const status = await httpJson<{ ok: boolean; error: string }>(node.url, 'GET', '/api/compute/status');
  assert.equal(status.status, 404);
  assert.match(status.data.error, /未启用/);

  const tools = node.teamd.tools.list().map((tool) => tool.name);
  assert.deepEqual(tools, []);
  const health = await httpJson<{ ok: boolean }>(node.url, 'GET', '/api/health');
  assert.equal(health.data.ok, true, '核心接口必须照常可用');
});

test('算力打开时：工具注册且状态接口可用', async () => {
  const cluster = await createCluster('module-on');
  clusters.push(cluster);
  const node = await addNode(cluster, '甲', { computeEnabled: true });
  await httpJson(node.url, 'POST', '/api/projects', { name: '允许借算力' });

  const status = await httpJson<Record<string, unknown>>(node.url, 'GET', '/api/compute/status');
  assert.equal(status.status, 200, JSON.stringify(status.data));
  const tools = node.teamd.tools.list().map((tool) => tool.name);
  assert.ok(tools.includes('compute_request'), `已注册工具：${tools.join(',')}`);
  assert.ok(tools.includes('compute_status'));
  assert.ok(tools.includes('compute_set_state'));
});

test('删掉 packages/compute 后：核心单测全绿，teamd 照常启动', async () => {
  const temp = makeTempDir('team-nocompute-');
  temps.push(temp);
  copyTree(root, temp, ['packages/compute', 'tests/unit/compute-match.test.ts', 'tests/unit/compute-state.test.ts', 'tests/unit/compute-negotiate.test.ts', 'tests/unit/compute-lease.test.ts']);

  const run = spawnProcess({
    command: process.execPath,
    args: ['--test', 'tests/unit/*.test.ts'],
    cwd: temp,
  });
  const timeout = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    const timer = setTimeout(() => resolve({ code: -1, signal: 'timeout' }), 120_000);
    if (typeof timer.unref === 'function') timer.unref();
  });
  const result = await Promise.race([run.done, timeout]);
  assert.equal(result.code, 0, `无算力版本的单测必须全绿（code=${String(result.code)}）`);

  // 真的把 teamd 拉起来：算力目录不存在也只能退化，不能崩
  writeFileAtomic(
    path.join(temp, 'probe.ts'),
    [
      "import { createTeamd } from './apps/teamd/main.ts';",
      'const teamd = createTeamd({ dataDir: "./probe-data", port: 0, quiet: true, computeEnabled: true });',
      'const info = await teamd.start();',
      'const response = await fetch(info.url + "/api/compute/status");',
      'console.log(JSON.stringify({ computeStatus: response.status, tools: teamd.tools.list().length }));',
      'await teamd.stop();',
      '',
    ].join('\n'),
  );
  const probe = spawnProcess({ command: process.execPath, args: ['probe.ts'], cwd: temp });
  let stdout = '';
  probe.child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  const done = await Promise.race([
    probe.done,
    new Promise<{ code: number | null }>((resolve) => {
      const timer = setTimeout(() => resolve({ code: -1 }), 60_000);
      if (typeof timer.unref === 'function') timer.unref();
    }),
  ]);
  assert.equal(done.code, 0, `teamd 必须能在没有 compute 目录时启动：${stdout}`);
  const line = stdout.split('\n').reverse().find((item) => item.trim().startsWith('{'));
  assert.ok(line !== undefined, `探针没有输出 JSON：${stdout}`);
  const parsed = JSON.parse(line!) as { computeStatus: number; tools: number };
  assert.equal(parsed.computeStatus, 404);
  assert.equal(parsed.tools, 0);
});

/** 复制源码树（跳过数据目录与不需要的路径）。 */
function copyTree(from: string, to: string, excludes: string[]): void {
  const normalized = excludes.map((item) => item.replaceAll('\\', '/'));
  const files = listFilesRecursive(from, { ignore: ['.team', 'node_modules', '.垃圾', '.git'] });
  for (const file of files) {
    const rel = file.rel.replaceAll('\\', '/');
    if (normalized.some((pattern) => rel === pattern || rel.startsWith(`${pattern}/`))) continue;
    const target = path.join(to, rel);
    mkdirp(path.dirname(target));
    writeFileAtomic(target, readFileBuffer(file.abs));
  }
  // 至少确认 package.json 与 protocol 都在
  assert.ok(readTextFile(path.join(to, 'package.json')).includes('"type": "module"'));
}
