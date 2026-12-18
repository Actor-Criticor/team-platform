import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCloudRepo } from '../../packages/sync/cloud-repo.ts';
import { buildInvite, parseInvite } from '../../apps/teamd/invite.ts';
import type { Project } from '../../packages/protocol/types.ts';

function project(cloud?: Project['cloud']): Project {
  return {
    projectId: 'p_test0001',
    name: '测试队',
    createdAt: 1,
    leaderId: 'm_leader',
    inviteSecret: 'secret',
    hubUrls: ['http://127.0.0.1:7301'],
    settings: { approvalDirs: [], stewards: [], snapshotIntervalMs: 600000, previewEnabled: false },
    ...(cloud === undefined ? {} : { cloud }),
  };
}

test('parseCloudRepo：Gitee / GitHub 地址与 owner/repo 简写', () => {
  assert.deepEqual(parseCloudRepo('https://gitee.com/actor-critic-gitee/testing', 'gitee'), {
    provider: 'gitee',
    owner: 'actor-critic-gitee',
    repo: 'testing',
  });
  assert.deepEqual(parseCloudRepo('https://gitee.com/team/mailbox.git', 'gitee'), {
    provider: 'gitee',
    owner: 'team',
    repo: 'mailbox',
  });
  assert.deepEqual(parseCloudRepo('team/mailbox', 'gitee'), { provider: 'gitee', owner: 'team', repo: 'mailbox' });
  assert.deepEqual(parseCloudRepo('https://github.com/team/mailbox', 'github'), {
    provider: 'github',
    owner: 'team',
    repo: 'mailbox',
  });
  // 地址与 provider 不一致、或明显非法时返回 null
  assert.equal(parseCloudRepo('https://github.com/team/mailbox', 'gitee'), null);
  assert.equal(parseCloudRepo('https://gitee.com/team', 'gitee'), null);
  assert.equal(parseCloudRepo('', 'gitee'), null);
});

test('邀请包：带云端配置往返；旧邀请包没有 cloud 也能解析', () => {
  const cloud = {
    provider: 'gitee' as const,
    owner: 'team',
    repo: 'mailbox',
    token: 't0ken',
    branch: 'master',
  };
  const encoded = buildInvite(project(cloud), 7301);
  assert.match(encoded, /^TEAM1:/);
  const parsed = parseInvite(encoded);
  assert.equal(parsed.projectId, 'p_test0001');
  assert.deepEqual(parsed.cloud, cloud);

  const plain = parseInvite(buildInvite(project(), 7301));
  assert.equal(plain.cloud, undefined);

  // 旧版邀请包（没有 cloud 字段）照常解析
  const legacy = `TEAM1:${Buffer.from(
    JSON.stringify({ projectName: '旧项目', projectId: 'p_old', secret: 's', hubUrls: ['http://127.0.0.1:7301'] }),
    'utf8',
  ).toString('base64url')}`;
  assert.equal(parseInvite(legacy).cloud, undefined);
});

test('邀请包：云端配置不完整时拒绝（避免半套配置把成员带进 Hub 模式）', () => {
  const bad = `TEAM1:${Buffer.from(
    JSON.stringify({
      projectName: '坏包',
      projectId: 'p_bad',
      secret: 's',
      hubUrls: ['http://127.0.0.1:7301'],
      cloud: { provider: 'gitee', owner: 'team', repo: 'mailbox' },
    }),
    'utf8',
  ).toString('base64url')}`;
  assert.throws(() => parseInvite(bad), /云端中转配置不完整/);
});
