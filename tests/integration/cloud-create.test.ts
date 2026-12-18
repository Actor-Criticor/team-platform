import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, mkdirp, readTextFile, removeTree, writeFileAtomic } from '../../packages/platform/file.ts';
import { createTeamd } from '../../apps/teamd/main.ts';
import type { Teamd } from '../../apps/teamd/main.ts';
import { parseInvite } from '../../apps/teamd/invite.ts';
import { readBinding } from '../../apps/teamd/binding.ts';
import { EV } from '../../packages/protocol/events.ts';
import { createMockCloud } from './cloud-support.ts';
import { addNode, createCluster, httpJson, repoDir, waitFor, type Node } from './support.ts';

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

test('建队校验：令牌无效、GitHub 地址/provider、缺令牌、仓库已被占用都不建项目', async () => {
  const clean = await createMockCloud({ token: 'test-token' });
  cleanups.push(() => clean.stop());
  const used = await createMockCloud({ token: 'test-token' });
  cleanups.push(() => used.stop());
  used.seed('events/node-x/batch.jsonl', '{}\n');
  const root = makeTempDir('team-cloud-create-');
  cleanups.push(async () => removeTree(root));
  const a = await startNode(root, '甲');

  const badToken = await httpJson(a.url, 'POST', '/api/projects', {
    name: '坏令牌',
    cloud: { repo: 'https://gitee.com/team/mailbox', token: 'wrong-token', apiBase: clean.apiBase },
  });
  assert.equal(badToken.status, 400, JSON.stringify(badToken.data));
  assert.equal(badToken.data.code, 'CLOUD_UNREACHABLE');

  const githubUrl = await httpJson(a.url, 'POST', '/api/projects', {
    name: 'GitHub 地址',
    cloud: { repo: 'https://github.com/team/mailbox', token: 'test-token', apiBase: clean.apiBase },
  });
  assert.equal(githubUrl.status, 400, JSON.stringify(githubUrl.data));
  assert.equal(githubUrl.data.code, 'BAD_INPUT');
  assert.match(githubUrl.data.error, /gitee/i);

  const githubProvider = await httpJson(a.url, 'POST', '/api/projects', {
    name: 'GitHub provider',
    cloud: { provider: 'github', repo: 'team/mailbox', token: 'test-token', apiBase: clean.apiBase },
  });
  assert.equal(githubProvider.status, 400, JSON.stringify(githubProvider.data));
  assert.equal(githubProvider.data.code, 'BAD_INPUT');

  const noToken = await httpJson(a.url, 'POST', '/api/projects', {
    name: '缺令牌',
    cloud: { repo: 'team/mailbox', apiBase: clean.apiBase },
  });
  assert.equal(noToken.status, 400, JSON.stringify(noToken.data));
  assert.equal(noToken.data.code, 'BAD_INPUT');

  const occupied = await httpJson(a.url, 'POST', '/api/projects', {
    name: '被占用仓库',
    cloud: { repo: 'team/mailbox', token: 'test-token', apiBase: used.apiBase },
  });
  assert.equal(occupied.status, 400, JSON.stringify(occupied.data));
  assert.equal(occupied.data.code, 'CLOUD_REPO_IN_USE');
  assert.match(occupied.data.error, /events\//);

  // 以上失败都不留下项目或工作区绑定
  assert.equal(a.teamd.store.listProjects().length, 0);
  assert.equal(readBinding(a.workspace), null);
  const status = await httpJson(a.url, 'GET', '/api/status');
  assert.equal(status.data.project, null);

  // 同一个节点换一个干净仓库可以正常建队（前面失败没有留下脏状态）
  const ok = await httpJson<{ project: { projectId: string }; invite: string }>(a.url, 'POST', '/api/projects', {
    name: '干净仓库',
    cloud: { repo: 'team/mailbox', token: 'test-token', apiBase: clean.apiBase },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(parseInvite(ok.data.invite).cloud?.repo, 'mailbox');
  assert.equal(a.teamd.store.listProjects().length, 1);
});

test('旧项目迁移：队长一次性绑定 → 新邀请包带仓库 → 已有成员导入不重复发 member.joined → 双方继续同步', async () => {
  const cloud = await createMockCloud({ token: 'test-token' });
  cleanups.push(() => cloud.stop());
  const cluster = await createCluster('cloud-legacy');
  cleanups.push(() => cluster.stop());
  const a = await addNode(cluster, '甲');
  const b = await addNode(cluster, '乙');
  const c = await addNode(cluster, '丙');

  // 0.4.0 之前的旧项目：建队不带 cloud，走本地 Hub
  const created = await httpJson<{ project: { projectId: string }; invite: string }>(a.url, 'POST', '/api/projects', {
    name: '旧项目',
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const projectId = created.data.project.projectId;
  const oldInvite = created.data.invite;
  assert.equal(parseInvite(oldInvite).cloud, undefined);

  // 乙用旧邀请包加入 Hub 项目，并先提交一版（成为绑定后要补种的历史）
  const oldJoin = await httpJson(b.url, 'POST', '/api/join', { invite: oldInvite, displayName: '乙' });
  assert.equal(oldJoin.status, 200, JSON.stringify(oldJoin.data));
  writeFileAtomic(path.join(repoDir(b), 'hub-first.txt'), '乙在旧 Hub 时代的提交\n');
  const oldSubmit = await httpJson<{ status: string }>(b.url, 'POST', `/api/projects/${projectId}/submit`, {
    message: 'Hub 时代提交',
  });
  assert.equal(oldSubmit.status, 200, JSON.stringify(oldSubmit.data));
  assert.equal(oldSubmit.data.status, 'accepted');
  await waitFor('甲通过 Hub 收到乙的提交', 20_000, () => {
    const latest = a.teamd.store.latestSnapshot(projectId);
    return latest !== null && latest.files['hub-first.txt'] !== undefined;
  });

  // 旧项目升级后一次性绑定团队仓库；补种本机已有历史事件
  const bound = await httpJson(a.url, 'POST', '/api/project/cloud', {
    repo: 'https://gitee.com/team/legacy',
    token: 'test-token',
    apiBase: cloud.apiBase,
  });
  assert.equal(bound.status, 200, JSON.stringify(bound.data));
  assert.equal(bound.data.bound, true);
  assert.equal(bound.data.cloud.repo, 'legacy');
  assert.equal(a.teamd.store.getProject(projectId)?.cloud?.branch, 'master');
  await waitFor('团队仓库收到旧项目历史事件', 20_000, () =>
    cloud.commits.some((commit) => commit.paths.some((p) => p.startsWith('events/'))),
  );
  await waitFor('团队仓库收到旧项目历史内容', 20_000, () =>
    [...cloud.files.keys()].some((key) => key.startsWith('objects/')),
  );

  // 绑定后锁定
  const relock = await httpJson(a.url, 'POST', '/api/project/cloud', {
    repo: 'team/other',
    token: 'test-token',
    apiBase: cloud.apiBase,
  });
  assert.equal(relock.status, 409, JSON.stringify(relock.data));
  assert.equal(relock.data.code, 'CLOUD_LOCKED');

  // 新邀请包带团队仓库
  const inviteRes = await httpJson<{ invite: string }>(a.url, 'POST', `/api/projects/${projectId}/invite`, {});
  assert.equal(inviteRes.status, 200);
  const newInvite = inviteRes.data.invite;
  assert.equal(parseInvite(newInvite).cloud?.repo, 'legacy');
  assert.equal(parseInvite(newInvite).cloud?.token, 'test-token');

  // 未加入的丙先看预览：显示项目名+团队仓库，但不写入任何状态
  const preview = await httpJson(c.url, 'POST', '/api/join', { invite: newInvite, preview: true });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.preview, true);
  assert.equal(preview.data.projectName, '旧项目');
  assert.equal(preview.data.cloud.owner, 'team');
  assert.equal(preview.data.cloud.repo, 'legacy');
  assert.equal(c.teamd.store.listProjects().length, 0, '预览不应真的加入');
  assert.equal(readBinding(c.workspace), null);

  // 已有成员乙导入新邀请包：只补上未绑定的团队仓库，不重复发 member.joined
  const bMemberId = b.teamd.config.memberId;
  const joinedBefore = b.teamd.store
    .latestEvents(projectId, 500)
    .filter((event) => event.type === EV.MEMBER_JOINED && (event.payload as { memberId?: string }).memberId === bMemberId).length;
  assert.equal(joinedBefore, 1, '乙最初通过 Hub 加入时有一条 member.joined');

  const imported = await httpJson(b.url, 'POST', '/api/join', { invite: newInvite });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.equal(b.teamd.store.getProject(projectId)?.cloud?.repo, 'legacy');
  const joinedAfter = b.teamd.store
    .latestEvents(projectId, 500)
    .filter((event) => event.type === EV.MEMBER_JOINED && (event.payload as { memberId?: string }).memberId === bMemberId).length;
  assert.equal(joinedAfter, 1, '导入邀请包不重复发 member.joined');
  assert.equal(b.teamd.store.getMember(projectId, bMemberId)?.role, 'member');
  assert.equal(b.teamd.store.getMember(projectId, a.teamd.config.memberId)?.role, 'leader');

  // 乙导入后走团队仓库提交新文件；甲主动拉一次后收到
  const eventsBefore = cloud.commits.filter((commit) => commit.paths.some((p) => p.startsWith('events/'))).length;
  writeFileAtomic(path.join(repoDir(b), 'after-cloud.txt'), '导入邀请包后走团队仓库\n');
  const newSubmit = await httpJson<{ status: string; snapshotId: string }>(b.url, 'POST', `/api/projects/${projectId}/submit`, {
    message: '导入后提交',
  });
  assert.equal(newSubmit.status, 200, JSON.stringify(newSubmit.data));
  assert.equal(newSubmit.data.status, 'accepted');
  await waitFor('团队仓库收到乙的新事件', 20_000, () =>
    cloud.commits.filter((commit) => commit.paths.some((p) => p.startsWith('events/'))).length > eventsBefore,
  );
  const pulled = await httpJson(a.url, 'POST', `/api/projects/${projectId}/pull`, {});
  assert.equal(pulled.status, 200, JSON.stringify(pulled.data));
  await waitFor('甲通过团队仓库收到乙的新快照', 20_000, () => {
    const latest = a.teamd.store.latestSnapshot(projectId);
    return latest !== null && latest.files['after-cloud.txt'] !== undefined;
  });
  await waitFor('甲拉到乙的新内容', 20_000, () => {
    const latest = a.teamd.store.latestSnapshot(projectId);
    const hash = latest?.files['after-cloud.txt']?.hash;
    return hash !== undefined && a.teamd.cas.has(hash);
  });

  // 已有成员再次导入另一个仓库的邀请包不会换掉已绑定的仓库
  const wrongInvite = `TEAM1:${Buffer.from(
    JSON.stringify({
      projectName: '旧项目',
      projectId,
      secret: parseInvite(newInvite).secret,
      hubUrls: parseInvite(newInvite).hubUrls,
      cloud: { provider: 'gitee', owner: 'team', repo: 'other', token: 'test-token', apiBase: cloud.apiBase },
    }),
    'utf8',
  ).toString('base64url')}`;
  const ignored = await httpJson(b.url, 'POST', '/api/join', { invite: wrongInvite });
  assert.equal(ignored.status, 200, JSON.stringify(ignored.data));
  assert.equal(b.teamd.store.getProject(projectId)?.cloud?.repo, 'legacy');
});
