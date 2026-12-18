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

test('parseCloudRepo：只认 Gitee 地址与 owner/repo 简写，GitHub 一律拒绝', () => {
  assert.deepEqual(parseCloudRepo('https://gitee.com/actor-critic-gitee/testing'), {
    provider: 'gitee',
    owner: 'actor-critic-gitee',
    repo: 'testing',
  });
  assert.deepEqual(parseCloudRepo('https://gitee.com/team/mailbox.git'), {
    provider: 'gitee',
    owner: 'team',
    repo: 'mailbox',
  });
  assert.deepEqual(parseCloudRepo('team/mailbox'), { provider: 'gitee', owner: 'team', repo: 'mailbox' });
  assert.equal(parseCloudRepo('https://github.com/team/mailbox'), null);
  assert.equal(parseCloudRepo('https://github.com/team/mailbox', 'gitee'), null);
  assert.equal(parseCloudRepo('https://gitee.com/team'), null);
  assert.equal(parseCloudRepo(''), null);
});

test('邀请包：带 Gitee 团队仓库配置往返；旧邀请包没有 cloud 也能解析', () => {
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

  // 0.3.5 及更早的邀请包（没有 cloud 字段）照常解析
  const legacy = `TEAM1:${Buffer.from(
    JSON.stringify({ projectName: '旧项目', projectId: 'p_old', secret: 's', hubUrls: ['http://127.0.0.1:7301'] }),
    'utf8',
  ).toString('base64url')}`;
  assert.equal(parseInvite(legacy).cloud, undefined);
});

test('邀请包：0.3.5 的 gitee 配置可继续读取，GitHub 配置和不完整配置被拒绝', () => {
  const inviteOf = (cloud: unknown): string =>
    `TEAM1:${Buffer.from(
      JSON.stringify({
        projectName: '测试队',
        projectId: 'p_bad',
        secret: 's',
        hubUrls: ['http://127.0.0.1:7301'],
        cloud,
      }),
      'utf8',
    ).toString('base64url')}`;

  // 0.3.5 的 Gitee 配置（含可选分支/apiBase）可直接升级读取
  const old = parseInvite(
    inviteOf({ provider: 'gitee', owner: 'team', repo: 'mailbox', token: 't', branch: 'master', apiBase: 'http://x' }),
  );
  assert.deepEqual(old.cloud, {
    provider: 'gitee',
    owner: 'team',
    repo: 'mailbox',
    token: 't',
    branch: 'master',
    apiBase: 'http://x',
  });

  // GitHub 不再支持（provider 或仓库都必须是 Gitee）
  assert.throws(
    () => parseInvite(inviteOf({ provider: 'github', owner: 'team', repo: 'mailbox', token: 't' })),
    /团队仓库配置不完整（只支持 Gitee）/,
  );
  assert.throws(
    () => parseInvite(inviteOf({ provider: 'gitee', owner: 'team', repo: 'mailbox' })),
    /团队仓库配置不完整（只支持 Gitee）/,
  );
});
