import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, mkdirp, readTextFile, removeTree, sleep, writeFileAtomic } from '../../packages/platform/file.ts';
import { createTeamd } from '../../apps/teamd/main.ts';
import type { Teamd } from '../../apps/teamd/main.ts';
import { parseInvite } from '../../apps/teamd/invite.ts';
import { createMockCloud } from './cloud-support.ts';
import { httpJson, repoDir, waitFor } from './support.ts';

type TestNode = { teamd: Teamd; url: string; dataDir: string; workspace: string };
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // 清场失败不影响测试结论
    }
  }
});

async function startNode(root: string, label: string): Promise<TestNode> {
  const dir = path.join(root, label);
  mkdirp(dir);
  const teamd = createTeamd({ dataDir: dir, port: 0, hubUrl: 'http://127.0.0.1:9', quiet: true, displayName: label, cloudPollMs: 800 });
  const info = await teamd.start();
  await teamd.ready;
  const node: TestNode = { teamd, url: info.url, dataDir: dir, workspace: teamd.config.workspaceDir };
  cleanups.push(async () => {
    try {
      await teamd.stop();
    } catch {
      // 已停止
    }
  });
  return node;
}

test('加入快路径：最新快照可用即可落地并发起提交，历史内容在后台补齐', async () => {
  // 挂起旧内容的 raw 读取：如果加入时等"全部历史内容"，join 会被卡住直到释放。
  let releaseOld: () => void = () => {};
  const oldGate = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });
  let blockedPath: string | null = null;
  const cloud = await createMockCloud({
    token: 'test-token',
    beforeRead: async (filePath) => {
      if (blockedPath !== null && filePath === blockedPath) await oldGate;
    },
  });
  cleanups.push(() => cloud.stop());
  const root = makeTempDir('team-cloud-fast-');
  cleanups.push(async () => removeTree(root));

  try {
    const a = await startNode(root, '甲');
    const created = await httpJson<{ project: { projectId: string }; invite: string }>(a.url, 'POST', '/api/projects', {
      name: '快路径',
      cloud: { repo: 'team/mailbox', token: 'test-token', apiBase: cloud.apiBase },
    });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    const projectId = created.data.project.projectId;
    const invite = created.data.invite;

    // 第一版：old.txt 内容 A
    writeFileAtomic(path.join(repoDir(a), 'data/old.txt'), '第一版\n');
    writeFileAtomic(path.join(repoDir(a), 'code/base.py'), 'base = 1\n');
    const first = await httpJson<{ status: string; snapshotId: string }>(a.url, 'POST', `/api/projects/${projectId}/submit`, {
      message: '第一版',
    });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(first.data.status, 'accepted');
    const snap1 = first.data.snapshotId;
    const oldHash = a.teamd.store.getSnapshot(projectId, snap1)!.files['data/old.txt']!.hash;
    await waitFor('团队仓库收到第一版内容', 20_000, () => cloud.files.has(`objects/${oldHash}`));

    // 第二版：old.txt 内容 B（最新快照不再引用旧 hash）
    writeFileAtomic(path.join(repoDir(a), 'data/old.txt'), '第二版\n');
    writeFileAtomic(path.join(repoDir(a), 'code/new.py'), 'new = 2\n');
    const second = await httpJson<{ status: string; snapshotId: string }>(a.url, 'POST', `/api/projects/${projectId}/submit`, {
      message: '第二版',
    });
    assert.equal(second.status, 200, JSON.stringify(second.data));
    assert.equal(second.data.status, 'accepted');
    const snap2 = second.data.snapshotId;
    const newHash = a.teamd.store.getSnapshot(projectId, snap2)!.files['data/old.txt']!.hash;
    assert.notEqual(newHash, oldHash);
    await waitFor('团队仓库收到第二版内容', 20_000, () => cloud.files.has(`objects/${newHash}`));

    // 从这里开始，任何读取旧 hash 的请求都会被挂起
    blockedPath = `objects/${oldHash}`;

    const b = await startNode(root, '乙');
    // 预览：先看项目名 + 团队仓库，不写入状态
    const preview = await httpJson(b.url, 'POST', '/api/join', { invite, preview: true });
    assert.equal(preview.status, 200, JSON.stringify(preview.data));
    assert.equal(preview.data.preview, true);
    assert.equal(preview.data.projectName, '快路径');
    assert.equal(parseInvite(invite).cloud?.repo, 'mailbox');
    assert.equal(b.teamd.store.listProjects().length, 0);
    assert.equal(preview.data.cloud?.repo, 'mailbox');

    // 加入：如果引擎等全部历史内容，这里会一直卡到旧内容 gate 释放
    const joinPromise = httpJson<{ joined?: boolean; projectName?: string }>(b.url, 'POST', '/api/join', {
      invite,
      displayName: '乙',
    });
    const joined = await Promise.race([joinPromise, sleep(10_000).then(() => null)]);
    if (joined === null) {
      releaseOld();
      const late = await joinPromise;
      assert.fail(`加入被历史内容阻塞了：${JSON.stringify(late.data)}`);
    }
    assert.equal(joined.status, 200, JSON.stringify(joined.data));
    assert.equal(joined.data.joined, true);

    // 最新快照已可用、工作副本已落地；旧内容还没拉（仍被挂起）
    assert.notEqual(b.teamd.store.getSnapshot(projectId, snap2), null, '最新快照清单应已落地');
    assert.equal(b.teamd.cas.has(oldHash), false, '历史旧内容此时还没拉（后台进行中）');
    assert.equal(readTextFile(path.join(repoDir(b), 'data/old.txt')), '第二版\n');
    assert.equal(readTextFile(path.join(repoDir(b), 'code/new.py')), 'new = 2\n');

    // 不等历史内容，立刻提交
    writeFileAtomic(path.join(repoDir(b), 'code/from-b.txt'), '乙立刻提交\n');
    const submitB = await httpJson<{ status: string; snapshotId: string }>(b.url, 'POST', `/api/projects/${projectId}/submit`, {
      message: '乙的第一版',
    });
    assert.equal(submitB.status, 200, JSON.stringify(submitB.data));
    assert.equal(submitB.data.status, 'accepted');

    // 甲能收到乙刚提交的文件（不依赖乙补齐历史）；反复拉直到乙的事件上传完成
    await waitFor('甲收到乙的快照', 25_000, async () => {
      const pulled = await httpJson(a.url, 'POST', `/api/projects/${projectId}/pull`, {});
      if (pulled.status !== 200) return false;
      const latest = a.teamd.store.latestSnapshot(projectId);
      return latest !== null && latest.files['code/from-b.txt'] !== undefined;
    });

    // 放行历史：后台补拉完成，旧版本内容也进入 B 的 CAS
    releaseOld();
    await waitFor('B 后台补齐旧内容', 25_000, () => b.teamd.cas.has(oldHash));
    assert.notEqual(b.teamd.store.getSnapshot(projectId, snap1), null, '旧快照清单也在后台落地');
  } finally {
    releaseOld();
  }
});
