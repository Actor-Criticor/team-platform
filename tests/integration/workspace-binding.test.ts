/**
 * 项目 ↔ 工作区绑定的集成测试（真起 teamd，但不跨节点）。
 *
 * 守的是这次重构最关键的一条语义：
 *   **谁决定"这个目录属于哪个项目"？——目录里的 `.team/project.json`，不是配置里的
 *   全局 projectId。** 换一台机器、拷一份目录、重启进程，绑定都要跟着目录走。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';

import { makeTempDir, mkdirp, removeTree } from '../../packages/platform/file.ts';
import { createTeamd } from '../../apps/teamd/main.ts';
import { bindingPath, readBinding } from '../../apps/teamd/binding.ts';

/** 建一个隔离的 dataDir + workspaceDir。 */
function makeDirs(name: string): { root: string; dataDir: string; workspaceDir: string } {
  const root = makeTempDir(`team-bind-${name}-`);
  const dataDir = path.join(root, 'data');
  const workspaceDir = path.join(root, 'project');
  mkdirp(dataDir);
  mkdirp(workspaceDir);
  return { root, dataDir, workspaceDir };
}

test('创建项目后，绑定写进工作区目录；重启后从绑定恢复项目', async () => {
  const dirs = makeDirs('create');
  let first: ReturnType<typeof createTeamd> | null = null;
  let second: ReturnType<typeof createTeamd> | null = null;
  try {
    first = createTeamd({ dataDir: dirs.dataDir, workspaceDir: dirs.workspaceDir, port: 0, quiet: true });
    await first.start();
    const created = await first.createProject({ name: '2026 数模国赛', displayName: '张三' });

    // 1) 绑定文件落盘，内容对
    const file = bindingPath(dirs.workspaceDir);
    assert.equal(fs.existsSync(file), true, `绑定文件应该写在 ${file}`);
    const binding = readBinding(dirs.workspaceDir);
    assert.equal(binding?.projectId, created.project.projectId);
    assert.equal(binding?.name, '2026 数模国赛');

    // 2) 数据库也在同一个工作区的 .team 下
    assert.equal(fs.existsSync(path.join(dirs.workspaceDir, '.team', 'team.db')), true);

    await first.stop();
    first = null;

    // 3) 新进程（模拟重启 / 换机器）只靠工作区目录就能恢复项目
    second = createTeamd({ dataDir: dirs.dataDir, workspaceDir: dirs.workspaceDir, port: 0, quiet: true });
    await second.start();
    await second.ready;
    assert.equal(second.state().projectId, created.project.projectId);
  } finally {
    if (first !== null) await first.stop().catch(() => {});
    if (second !== null) await second.stop().catch(() => {});
    removeTree(dirs.root);
  }
});

test('两个不同工作区各自绑定各自的项目，互不串味', async () => {
  const a = makeDirs('a');
  const b = makeDirs('b');
  let teamdA: ReturnType<typeof createTeamd> | null = null;
  let teamdB: ReturnType<typeof createTeamd> | null = null;
  try {
    teamdA = createTeamd({ dataDir: a.dataDir, workspaceDir: a.workspaceDir, port: 0, quiet: true });
    await teamdA.start();
    const projectA = await teamdA.createProject({ name: '项目 A', displayName: '张三' });

    teamdB = createTeamd({ dataDir: b.dataDir, workspaceDir: b.workspaceDir, port: 0, quiet: true });
    await teamdB.start();
    const projectB = await teamdB.createProject({ name: '项目 B', displayName: '张三' });

    assert.notEqual(projectA.project.projectId, projectB.project.projectId);
    assert.equal(readBinding(a.workspaceDir)?.projectId, projectA.project.projectId);
    assert.equal(readBinding(b.workspaceDir)?.projectId, projectB.project.projectId);
    assert.equal(teamdA.state().projectId, projectA.project.projectId);
    assert.equal(teamdB.state().projectId, projectB.project.projectId);
  } finally {
    if (teamdA !== null) await teamdA.stop().catch(() => {});
    if (teamdB !== null) await teamdB.stop().catch(() => {});
    removeTree(a.root);
    removeTree(b.root);
  }
});

test('绑定指向不存在的项目时按"未加入项目"处理，不崩', async () => {
  const dirs = makeDirs('dangling');
  let teamd: ReturnType<typeof createTeamd> | null = null;
  try {
    // 手工写一个指向不存在的项目的绑定
    mkdirp(path.join(dirs.workspaceDir, '.team'));
    fs.writeFileSync(
      bindingPath(dirs.workspaceDir),
      JSON.stringify({ projectId: 'p_does_not_exist', name: '幽灵项目', createdAt: 1 }),
      'utf8',
    );
    teamd = createTeamd({ dataDir: dirs.dataDir, workspaceDir: dirs.workspaceDir, port: 0, quiet: true });
    await teamd.start();
    await teamd.ready;
    assert.equal(teamd.state().projectId, null);
  } finally {
    if (teamd !== null) await teamd.stop().catch(() => {});
    removeTree(dirs.root);
  }
});
