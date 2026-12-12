/**
 * 项目防护：工作区已有项目时不允许新建第二个（事故回归）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDir, mkdirp, removeTree } from '../../packages/platform/file.ts';
import { createTeamd } from '../../apps/teamd/main.ts';

test('已有项目时再 createProject 必须被拒绝，且不产生第二个项目', async () => {
  const dir = makeTempDir('tp-guard-');
  const workspace = `${dir}/work`;
  mkdirp(workspace);
  const teamd = createTeamd({
    dataDir: dir,
    workspaceDir: workspace,
    port: 0,
    quiet: true,
  });
  try {
    await teamd.ready;
    const first = await teamd.createProject({ name: '第一个项目' });
    assert.ok(first.project.projectId);
    await assert.rejects(() => teamd.createProject({ name: '第二个项目' }), /已有项目/);
    assert.equal(teamd.store.listProjects().length, 1);
  } finally {
    await teamd.stop();
    removeTree(dir);
  }
});

test('绑定指向的项目不在库里时，createProject 提示重新加入而不是静默新建', async () => {
  const dir = makeTempDir('tp-guard-');
  const workspace = `${dir}/work`;
  mkdirp(workspace);
  mkdirp(`${workspace}/.team`);
  const fs = async () => await import('node:fs');
  const { writeFileSync } = await fs();
  writeFileSync(
    `${workspace}/.team/project.json`,
    JSON.stringify({ projectId: 'p_gone', name: '消失的项目', createdAt: Date.now() }),
    'utf8',
  );
  const teamd = createTeamd({
    dataDir: dir,
    workspaceDir: workspace,
    port: 0,
    quiet: true,
  });
  try {
    await teamd.ready;
    await assert.rejects(() => teamd.createProject({ name: '新项目' }), /重新加入/);
    assert.equal(teamd.store.listProjects().length, 0);
  } finally {
    await teamd.stop();
    removeTree(dir);
  }
});
