import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { makeTempDir, mkdirp, readTextFile, removeTree, writeFileAtomic } from '../../packages/platform/file.ts';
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

async function startNode(root: string, label: string, dataDir?: string): Promise<TestNode> {
  const dir = dataDir ?? path.join(root, label);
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

test('团队仓库：建队即配置 → 邀请包即最终版；加入直接拉取/上传；审批事件回传；离线重启补齐', async () => {
  const cloud = await createMockCloud({ token: 'test-token', failWrites: 2 });
  cleanups.push(() => cloud.stop());
  const root = makeTempDir('team-cloud-');
  cleanups.push(async () => removeTree(root));

  const a = await startNode(root, '甲');
  const created = await httpJson<{ project: { projectId: string }; invite: string }>(a.url, 'POST', '/api/projects', {
    name: '云端协作',
    cloud: { repo: 'https://gitee.com/team/mailbox', token: 'test-token', apiBase: cloud.apiBase },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const projectId = created.data.project.projectId;

  // 建队即绑定团队仓库；返回的邀请包就是最终版
  const parsedInvite = parseInvite(created.data.invite);
  assert.equal(parsedInvite.cloud?.provider, 'gitee');
  assert.equal(parsedInvite.cloud?.owner, 'team');
  assert.equal(parsedInvite.cloud?.repo, 'mailbox');
  assert.equal(parsedInvite.cloud?.branch, 'master');
  assert.equal(parsedInvite.cloud?.apiBase, cloud.apiBase);
  assert.equal(a.teamd.store.getProject(projectId)?.cloud?.repo, 'mailbox');

  // 只读的团队仓库信息：没有模式/可编辑字段
  const info = await httpJson(a.url, 'GET', '/api/project/cloud');
  assert.equal(info.status, 200);
  assert.equal(info.data.bound, true);
  assert.equal(info.data.locked, true);
  assert.equal(info.data.cloud.webUrl, 'https://gitee.com/team/mailbox');
  assert.equal(info.data.cloud.hasToken, true);
  assert.equal(info.data.mode, undefined);
  assert.equal(info.data.canEdit, undefined);
  assert.equal(JSON.stringify(info.data).includes('test-token'), false, '接口不回传令牌');

  // 云端出现事件批次与内容（seed / outbox）
  await waitFor('团队仓库收到事件批次', 15_000, () => cloud.commits.some((commit) => commit.paths.some((p) => p.startsWith('events/'))));
  await waitFor('团队仓库出现在线心跳', 15_000, () => [...cloud.files.keys()].some((k) => k.startsWith('presence/')));

  // 任何成员都能复制邀请包（这里由创建者再取一次，内容仍带团队仓库）
  const inviteRes = await httpJson<{ invite: string }>(a.url, 'POST', `/api/projects/${projectId}/invite`, {});
  assert.equal(inviteRes.status, 200);
  const invite = inviteRes.data.invite;
  assert.equal(parseInvite(invite).cloud?.repo, 'mailbox');

  // A 提交：一个文本 + 一个超过 5MB 的二进制（走分块）
  writeFileAtomic(path.join(repoDir(a), 'code/a.py'), 'print("云端")\n');
  const big = randomBytes(6 * 1024 * 1024);
  writeFileAtomic(path.join(repoDir(a), 'data/big.bin'), big);
  const submitted = await httpJson<{ status: string; snapshotId: string }>(a.url, 'POST', `/api/projects/${projectId}/submit`, {
    message: '第一版',
  });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.data));
  assert.equal(submitted.data.status, 'accepted');
  const snap1 = submitted.data.snapshotId;
  await waitFor('团队仓库收到分块对象', 20_000, () => [...cloud.files.keys()].some((key) => /^objects\/[0-9a-f]{64}\/m$/.test(key)));

  const b = await startNode(root, '乙');
  const joined = await httpJson(b.url, 'POST', '/api/join', { invite, displayName: '李同学' });
  assert.equal(joined.status, 200, JSON.stringify(joined.data));
  assert.equal(joined.data.joined, true);
  assert.equal(b.teamd.store.getProject(projectId)?.cloud?.repo, 'mailbox');

  await waitFor('B 收到快照', 25_000, () => b.teamd.store.getSnapshot(projectId, snap1) !== null);
  const manifest = b.teamd.store.getSnapshot(projectId, snap1)!;
  const textHash = manifest.files['code/a.py']!.hash;
  const bigHash = manifest.files['data/big.bin']!.hash;
  await waitFor('B 拉到文本内容', 25_000, () => b.teamd.cas.has(textHash));
  await waitFor('B 拉到分块内容', 30_000, () => b.teamd.cas.has(bigHash));
  assert.equal(b.teamd.cas.get(bigHash).equals(big), true);
  await waitFor('B 成员名单同步', 20_000, () => b.teamd.store.listMembers(projectId).length === 2);
  // A 立即拉一次（等价于「更新仓库」按钮），确认新成员事件也走同一信箱
  const pulled = await httpJson(a.url, 'POST', `/api/projects/${projectId}/pull`, {});
  assert.equal(pulled.status, 200, JSON.stringify(pulled.data));
  await waitFor('A 看到 B 入队', 20_000, () => a.teamd.store.listMembers(projectId).length === 2);
  await waitFor('B 工作副本落地', 25_000, () => {
    b.teamd.materializeSnapshot();
    try {
      return readTextFile(path.join(repoDir(b), 'code/a.py')) === 'print("云端")\n';
    } catch {
      return false;
    }
  });

  // 团队仓库建好后锁定：成员不能绑定/换仓库/停用；任何成员都能取邀请包
  const locked = await httpJson(b.url, 'POST', '/api/project/cloud', {
    repo: 'https://gitee.com/team/other',
    token: 'test-token',
    apiBase: cloud.apiBase,
  });
  assert.equal(locked.status, 409, JSON.stringify(locked.data));
  assert.equal(locked.data.code, 'CLOUD_LOCKED');
  const disabled = await httpJson(b.url, 'POST', '/api/project/cloud', { enabled: false });
  assert.equal(disabled.status, 409, JSON.stringify(disabled.data));
  assert.equal(b.teamd.store.getProject(projectId)?.cloud?.repo, 'mailbox');
  const infoB = await httpJson(b.url, 'GET', '/api/project/cloud');
  assert.equal(infoB.data.bound, true);
  assert.equal(infoB.data.locked, true);
  assert.equal(infoB.data.cloud.webUrl, 'https://gitee.com/team/mailbox');
  assert.equal(infoB.data.mode, undefined);
  assert.equal(infoB.data.canEdit, undefined);
  const inviteByB = await httpJson<{ invite: string }>(b.url, 'POST', `/api/projects/${projectId}/invite`, {});
  assert.equal(inviteByB.status, 200);
  assert.equal(parseInvite(inviteByB.data.invite).cloud?.repo, 'mailbox');

  // 审批链：A 提交（审批人=李同学）→ B 批准 → A 收到新快照
  writeFileAtomic(path.join(repoDir(a), 'code/b.py'), 'x=1\n');
  const pending = await httpJson<{ status: string; submissionId: string }>(a.url, 'POST', `/api/projects/${projectId}/submit`, {
    message: '待审批',
    reviewers: ['李同学'],
  });
  assert.equal(pending.status, 200, JSON.stringify(pending.data));
  assert.equal(pending.data.status, 'pending');
  const submissionId = pending.data.submissionId;
  await waitFor('B 收到待审批提交', 25_000, () => b.teamd.store.getSubmission(submissionId) !== null);
  const approved = await httpJson(b.url, 'POST', `/api/submissions/${submissionId}/approve`, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  await waitFor('A 收到审批结果', 25_000, () => {
    const latest = a.teamd.store.latestSnapshot(projectId);
    return latest !== null && latest.files['code/b.py'] !== undefined;
  });

  // B 离线；A 再提交；B 重启后从团队仓库补齐
  await b.teamd.stop();
  writeFileAtomic(path.join(repoDir(a), 'code/c.py'), 'z=3\n');
  const offline = await httpJson<{ snapshotId: string }>(a.url, 'POST', `/api/projects/${projectId}/submit`, {
    message: 'B 离线期间',
  });
  assert.equal(offline.status, 200, JSON.stringify(offline.data));
  const snap3 = offline.data.snapshotId;

  const b2 = await startNode(root, '乙-重启', b.dataDir);
  await waitFor('B 重启后收到离线快照', 30_000, () => b2.teamd.store.getSnapshot(projectId, snap3) !== null);
  const manifest3 = b2.teamd.store.getSnapshot(projectId, snap3)!;
  const cHash = manifest3.files['code/c.py']!.hash;
  await waitFor('B 重启后拉取内容', 25_000, () => b2.teamd.cas.has(cHash));
  await waitFor('B 重启后工作副本落地', 25_000, () => {
    b2.teamd.materializeSnapshot();
    try {
      return readTextFile(path.join(repoDir(b2), 'code/c.py')) === 'z=3\n';
    } catch {
      return false;
    }
  });

  // 云端不是只写不读：git 里的内容全部是合法 UTF-8/二进制，对象数可对账（至少一个分块集）
  assert.ok([...cloud.files.keys()].filter((key) => key.startsWith('objects/')).length >= 3);
});

test('团队仓库：建队后锁定，不能再绑定、换仓库或停用', async () => {
  const cloud = await createMockCloud({ token: 'test-token' });
  cleanups.push(() => cloud.stop());
  const root = makeTempDir('team-cloud-lock-');
  cleanups.push(async () => removeTree(root));
  const a = await startNode(root, '甲');
  const created = await httpJson<{ project: { projectId: string }; invite: string }>(a.url, 'POST', '/api/projects', {
    name: '锁定测试',
    cloud: { repo: 'team/mailbox', token: 'test-token', apiBase: cloud.apiBase },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const projectId = created.data.project.projectId;
  assert.equal(parseInvite(created.data.invite).cloud?.branch, 'master');

  const rebind = await httpJson(a.url, 'POST', '/api/project/cloud', {
    repo: 'team/other',
    token: 'test-token',
    apiBase: cloud.apiBase,
  });
  assert.equal(rebind.status, 409, JSON.stringify(rebind.data));
  assert.equal(rebind.data.code, 'CLOUD_LOCKED');
  const disabled = await httpJson(a.url, 'POST', '/api/project/cloud', { enabled: false });
  assert.equal(disabled.status, 409, JSON.stringify(disabled.data));
  const info = await httpJson(a.url, 'GET', '/api/project/cloud');
  assert.equal(info.data.bound, true);
  assert.equal(info.data.locked, true);
  assert.equal(a.teamd.store.getProject(projectId)?.cloud?.repo, 'mailbox');
  assert.equal(a.teamd.store.getProject(projectId)?.cloud?.branch, 'master');
});
