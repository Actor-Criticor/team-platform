import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, mkdirp, readTextFile, removeTree, writeFileAtomic } from '../../packages/platform/file.ts';
import { createTeamd } from '../../apps/teamd/main.ts';
import type { Teamd } from '../../apps/teamd/main.ts';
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
  const teamd = createTeamd({ dataDir: dir, port: 0, hubUrl: 'http://127.0.0.1:9', quiet: true, displayName: label, cloudPollMs: 500 });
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

test('迟到加入者按事件因果顺序回放：已接受的审批不能因"先看到 accepted、后看到 requested"而残留为待审批', async () => {
  const cloud = await createMockCloud({ token: 'test-token' });
  cleanups.push(() => cloud.stop());
  const root = makeTempDir('team-cloud-order-');
  cleanups.push(async () => removeTree(root));

  const a = await startNode(root, '甲');
  const created = await httpJson<{ project: { projectId: string }; invite: string }>(a.url, 'POST', '/api/projects', {
    name: '事件顺序',
    cloud: { repo: 'team/mailbox', token: 'test-token', apiBase: cloud.apiBase },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const projectId = created.data.project.projectId;
  const invite = created.data.invite;

  const b = await startNode(root, '乙');
  const joinedB = await httpJson(b.url, 'POST', '/api/join', { invite, displayName: '李同学' });
  assert.equal(joinedB.status, 200, JSON.stringify(joinedB.data));
  await waitFor('甲看到乙入队', 20_000, () => a.teamd.store.listMembers(projectId).length === 2);
  await waitFor('乙看到两人', 20_000, () => b.teamd.store.listMembers(projectId).length === 2);

  writeFileAtomic(path.join(repoDir(a), 'code/answer.txt'), 'v1\n');
  const pending = await httpJson<{ submissionId: string; status: string; reviewers: string[] }>(
    a.url,
    'POST',
    `/api/projects/${projectId}/submit`,
    { message: '请审批', reviewers: ['李同学'] },
  );
  assert.equal(pending.status, 200, JSON.stringify(pending.data));
  assert.equal(pending.data.status, 'pending');
  const submissionId = pending.data.submissionId;

  await waitFor('乙收到待审批', 20_000, () => b.teamd.store.getSubmission(submissionId) !== null);
  const approved = await httpJson(b.url, 'POST', `/api/submissions/${submissionId}/approve`, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  await waitFor('甲收到接受后的快照', 20_000, () => {
    const latest = a.teamd.store.latestSnapshot(projectId);
    return latest !== null && latest.files['code/answer.txt'] !== undefined;
  });

  // 审批人本机原本没有提交者的文件：审批后应把新文件补到工作副本，而不是在待提交里显示"删除"
  assert.equal(readTextFile(path.join(repoDir(b), 'code/answer.txt')), 'v1\n');
  assert.deepEqual(b.teamd.state().submit?.listChanges() ?? [], [], '审批人不应留下待提交的删除项');

  // 提交者收到新快照后，工作副本里的文件与主干一致，待提交列表应清空
  await waitFor('甲清掉已合入的变更', 20_000, () => (a.teamd.state().submit?.listChanges() ?? []).length === 0);

  // 丙是全新节点，此前没有任何本地事件；join 会一次性补拉全部历史事件。
  const c = await startNode(root, '丙');
  const joinedC = await httpJson(c.url, 'POST', '/api/join', { invite, displayName: '丙' });
  assert.equal(joinedC.status, 200, JSON.stringify(joinedC.data));
  await waitFor('丙补齐三人成员', 20_000, () => c.teamd.store.listMembers(projectId).length === 3);

  const submission = c.teamd.store.getSubmission(submissionId);
  assert.ok(submission !== null, '丙应能重建这条提交记录');
  assert.equal(submission.status, 'accepted', '丙看到的最终状态应为已接受，而不是待审批');
  assert.deepEqual(
    c.teamd.store.listSubmissions(projectId, 'pending').filter((item) => item.submissionId === submissionId),
    [],
    '丙的待审批列表不应残留已接受的提交',
  );

  // 来源事件顺序确实是"倒着读"的，这里显式断言历史同时包含 requested 与 accepted 两个事件。
  const types = c.teamd.store
    .latestEvents(projectId, 200)
    .filter((event) => (event.payload as { submissionId?: string } | null)?.submissionId === submissionId)
    .map((event) => event.type);
  assert.ok(types.includes('submit.requested'), '丙本地应有 submit.requested');
  assert.ok(types.includes('submit.accepted'), '丙本地应有 submit.accepted');
});
