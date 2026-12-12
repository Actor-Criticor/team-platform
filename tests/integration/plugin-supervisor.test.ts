/**
 * teamd 进程管理器的集成测试（真起 node 子进程，走真 HTTP）。
 *
 * 守的是"二级开关打开后平台真的起来"这条链路：
 *   spawn → 健康检查 → 建项目 → 绑定落盘 → 重复打开时接管而不是起第二个 → 关闭时停掉。
 *
 * 这条链路是面板开关唯一依赖的东西，它断了用户看到的就是"点了没反应"。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';

import { makeTempDir, mkdirp, removeTree } from '../../packages/platform/file.ts';
import { TeamdSupervisor } from '../../plugin/lib/teamd.js';
import { readProjectBinding, workspaceIsActive } from '../../plugin/lib/binding.js';
import { enableWorkspace } from '../../plugin/lib/binding.js';
import { requestJson } from '../../plugin/lib/util.js';

const REPO = path.resolve(import.meta.dirname, '..', '..');

/** 找一个当前空闲的端口（用完立刻释放，测试内独占）。 */
async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as net.AddressInfo;
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

/** 建一套隔离目录。 */
function makeDirs(name: string) {
  const root = makeTempDir(`team-sup-${name}-`);
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'project');
  mkdirp(dataDir);
  mkdirp(workspace);
  return { root, dataDir, workspace };
}

test('打开开关 → teamd 起来 → 建项目 → 绑定落盘 → 再次打开时接管 → 关闭时停掉', async () => {
  const dirs = makeDirs('lifecycle');
  const port = await freePort();
  const supervisor = new TeamdSupervisor({ repoPath: REPO, port, dataDir: dirs.dataDir });
  try {
    // 1) 首次启动
    const started = await supervisor.ensureRunning(dirs.workspace);
    assert.equal(started.ok, true, `teamd 应该起来：${started.error ?? ''}`);
    assert.equal(started.adopted, false);

    // 2) 真的能服务
    const status = await requestJson(`http://127.0.0.1:${port}`, '/api/status', { timeoutMs: 3000 });
    assert.equal(status?.ok, true);
    assert.equal(path.resolve(status.node.workspaceDir), path.resolve(dirs.workspace));

    // 3) 建项目 → 绑定写进工作区
    const created = await requestJson(`http://127.0.0.1:${port}`, '/api/projects', {
      method: 'POST',
      body: { name: '2026 数模国赛', displayName: '张三' },
      timeoutMs: 5000,
    });
    const projectId = created?.project?.projectId;
    assert.ok(typeof projectId === 'string' && projectId.startsWith('p_'), '应返回项目 id');

    const binding = readProjectBinding(dirs.workspace);
    assert.equal(binding?.projectId, projectId);
    assert.equal(binding?.name, '2026 数模国赛');

    // 4) 开关 + 绑定齐了 ⇒ 这个工作区算激活
    enableWorkspace(dirs.workspace);
    assert.equal(workspaceIsActive(dirs.workspace), true);

    // 5) 同一个管理器再打开一次：幂等，不会起第二个进程
    const again = await supervisor.ensureRunning(dirs.workspace);
    assert.equal(again.ok, true);
    assert.equal(again.adopted, false, '同一管理器自己起的进程不算接管');

    // 6) 换一个管理器（模拟 DSH 重启后插件重建）→ 应该接管已在跑的进程
    const restarted = new TeamdSupervisor({ repoPath: REPO, port, dataDir: dirs.dataDir });
    const taken = await restarted.ensureRunning(dirs.workspace);
    assert.equal(taken.ok, true);
    assert.equal(taken.adopted, true, '新实例应接管已在运行的 teamd');

    // 接管来的进程不归它管，关闭时不能杀
    await restarted.stop();
    const stillAlive = await requestJson(`http://127.0.0.1:${port}`, '/api/status', { timeoutMs: 2000 });
    assert.equal(stillAlive?.ok, true, '接管方关闭时不应杀掉原进程');

    // 7) 真正的主人关闭
    await supervisor.stop();
    assert.equal(supervisor.snapshot().running, false);
  } finally {
    await supervisor.stop().catch(() => {});
    removeTree(dirs.root);
  }
});

test('端口被另一个工作区的 teamd 占着时，明确报错而不是抢端口', async () => {
  const a = makeDirs('a');
  const b = makeDirs('b');
  const port = await freePort();
  const first = new TeamdSupervisor({ repoPath: REPO, port, dataDir: a.dataDir });
  const second = new TeamdSupervisor({ repoPath: REPO, port, dataDir: b.dataDir });
  try {
    const started = await first.ensureRunning(a.workspace);
    assert.equal(started.ok, true, started.error ?? '');

    const conflict = await second.ensureRunning(b.workspace);
    assert.equal(conflict.ok, false);
    assert.match(String(conflict.error), /另一个工作区|占用/);
  } finally {
    await first.stop().catch(() => {});
    await second.stop().catch(() => {});
    removeTree(a.root);
    removeTree(b.root);
  }
});

test('teamd 入口不存在时给出可读错误（不是静默失败）', async () => {
  const dirs = makeDirs('missing');
  const port = await freePort();
  const supervisor = new TeamdSupervisor({ repoPath: path.join(dirs.root, 'no-such-repo'), port });
  try {
    const result = await supervisor.ensureRunning(dirs.workspace);
    assert.equal(result.ok, false);
    assert.match(String(result.error), /找不到 teamd 入口/);
  } finally {
    await supervisor.stop().catch(() => {});
    removeTree(dirs.root);
  }
});

test('工作区目录里会生成 .team，且 .git 存在时自动忽略它', async () => {
  const dirs = makeDirs('gitignore');
  const port = await freePort();
  // 造一个"看起来是 git 仓库"的目录
  fs.mkdirSync(path.join(dirs.workspace, '.git'), { recursive: true });
  const supervisor = new TeamdSupervisor({ repoPath: REPO, port, dataDir: dirs.dataDir });
  try {
    const started = await supervisor.ensureRunning(dirs.workspace);
    assert.equal(started.ok, true, started.error ?? '');
    enableWorkspace(dirs.workspace);
    const ignoreFile = path.join(dirs.workspace, '.gitignore');
    assert.equal(fs.existsSync(ignoreFile), true);
    assert.match(fs.readFileSync(ignoreFile, 'utf8'), /^\.team\/$/m);
  } finally {
    await supervisor.stop().catch(() => {});
    removeTree(dirs.root);
  }
});
