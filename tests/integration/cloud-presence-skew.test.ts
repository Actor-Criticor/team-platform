import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, mkdirp, removeTree } from '../../packages/platform/file.ts';
import { createTeamd } from '../../apps/teamd/main.ts';
import type { Teamd } from '../../apps/teamd/main.ts';
import { createMockCloud } from './cloud-support.ts';
import { httpJson, waitFor } from './support.ts';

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
  const teamd = createTeamd({ dataDir: dir, port: 0, hubUrl: 'http://127.0.0.1:9', quiet: true, displayName: label, cloudPollMs: 400 });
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

test('在线判定用 Gitee 服务端时间：成员机器时钟慢 5 分钟也不会被误判离线', async () => {
  const cloud = await createMockCloud({ token: 'test-token' });
  cleanups.push(() => cloud.stop());
  const root = makeTempDir('team-cloud-skew-');
  cleanups.push(async () => removeTree(root));

  const a = await startNode(root, '甲');
  const created = await httpJson<{ project: { projectId: string }; invite: string }>(a.url, 'POST', '/api/projects', {
    name: '时钟偏差',
    displayName: '甲',
    cloud: { repo: 'team/mailbox', token: 'test-token', apiBase: cloud.apiBase },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const projectId = created.data.project.projectId;
  const invite = created.data.invite;
  const memberA = a.teamd.config.memberId;

  // 先让 A 的 member.joined 事件写进团队仓库，再模拟 A 停机
  await waitFor('A 的事件已上传', 15_000, () => a.teamd.store.outboxCount() === 0 && [...cloud.files.keys()].some((key) => key.startsWith('events/')));

  // 模拟 A 的机器时钟慢 5 分钟：心跳文件里的 lastSeen 是旧时间，但 Gitee 提交发生在刚刚。
  await a.teamd.stop();
  cloud.seed(
    `presence/${memberA}.json`,
    JSON.stringify({
      memberId: memberA,
      projectId,
      state: 'present',
      connection: 'connected',
      lastSeen: Date.now() - 5 * 60_000,
    }),
    `tp:presence:${memberA}`,
  );

  const b = await startNode(root, '乙');
  const joined = await httpJson(b.url, 'POST', '/api/join', { invite, displayName: '乙' });
  assert.equal(joined.status, 200, JSON.stringify(joined.data));

  // 等待乙看到 A 成员与心跳
  await waitFor('乙看到 A 成员', 20_000, () => b.teamd.store.listMembers(projectId).length === 2);
  await waitFor('乙看到 A 在线（忽略 A 机器时钟偏差）', 20_000, async () => {
    const center = await httpJson<{ members: Array<{ displayName: string; online: boolean }> }>(b.url, 'GET', '/api/center');
    return center.data.members.some((member) => member.displayName === '甲' && member.online === true);
  });
});
