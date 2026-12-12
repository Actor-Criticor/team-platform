/**
 * AI 固定动作通道单测：
 *  - 只接受白名单动作
 *  - 多余参数直接拒绝
 *  - 非法参数（路径、枚举、整数范围）在校验层拦下，不触达业务层
 *
 * 用空 deps 即可：这些用例都在调业务前就应当被拒绝。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { AGENT_ACTIONS, handleAgentRequest } from '../../apps/teamd/agent.ts';

// 这些用例都会在校验层/项目检查层被拦下，不需要真实业务依赖
const deps = {
  state: () => ({ projectId: null, tracker: null, submit: null, sync: null }),
  config: { memberId: 'm_test', displayName: '测试', nodeId: 'node_test', workspaceDir: '' },
} as never;

test('AGENT_ACTIONS 是固定枚举且无重复', () => {
  assert.ok(AGENT_ACTIONS.length >= 10);
  assert.equal(new Set(AGENT_ACTIONS).size, AGENT_ACTIONS.length);
});

test('未知动作直接 400，并且提示允许的动作', async () => {
  const result = await handleAgentRequest(deps, { action: 'drop_database' });
  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'BAD_ACTION');
  assert.match(String(result.body.error), /未知动作/);
});

test('请求体必须是对象', async () => {
  for (const bad of [null, 'x', 42, [1, 2]]) {
    const result = await handleAgentRequest(deps, bad);
    assert.equal(result.status, 400);
  }
});

test('缺少 action 被拒绝', async () => {
  const result = await handleAgentRequest(deps, {});
  assert.equal(result.status, 400);
});

test('多余字段被拒绝（防止 AI 往业务层塞私货）', async () => {
  const result = await handleAgentRequest(deps, { action: 'status', evil: true });
  assert.equal(result.status, 400);
  assert.match(String(result.body.error), /不允许的字段/);
});

test('参数类型/范围在业务调用前就拦下', async () => {
  const badList = await handleAgentRequest(deps, { action: 'list_changes', limit: -5 });
  assert.equal(badList.status, 400);
  const badCompute = await handleAgentRequest(deps, { action: 'compute_request', cpu: 0, memoryMb: 1024, purpose: 'x' });
  assert.equal(badCompute.status, 400);
  const badResolve = await handleAgentRequest(deps, {
    action: 'conflict_resolve',
    conflictId: 'c_x',
    action2: 'hack',
  });
  assert.equal(badResolve.status, 400);
  const badPath = await handleAgentRequest(deps, {
    action: 'submit',
    message: 'x',
    paths: ['../etc/passwd'],
  });
  assert.equal(badPath.status, 400, '越界路径应该在提交前被拒绝');
});
