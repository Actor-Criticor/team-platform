/**
 * 插件侧工作区判定与工具定义的单元测试。
 *
 * 这组测试守的是整个重构的核心不变量：
 *   会话带不带团队能力，只由"它的 cwd 里有没有 .team/enabled + project.json"决定。
 * 判定逻辑一旦跑偏，就会退回到"所有会话都多一堆工具"的老毛病。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  disableWorkspace,
  enableWorkspace,
  isWorkspaceEnabled,
  matchWorkspace,
  projectBindingPath,
  readProjectBinding,
  workspaceIsActive,
} from '../../plugin/lib/binding.js';
import { buildIdentityCard, escapeData, formatSessionCard } from '../../plugin/lib/card.js';
import { createTeamTools } from '../../plugin/lib/tools.js';
import { appendLineOnce, readJsonSafe, writeJsonAtomic } from '../../plugin/lib/util.js';

/** 建一个临时工作区目录。 */
function makeWorkspace(prefix = 'tp-ws-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 写项目绑定（模拟 teamd 的行为）。 */
function writeBinding(workspaceDir: string, projectId = 'p_test', name = '国赛'): void {
  writeJsonAtomic(projectBindingPath(workspaceDir), { projectId, name, createdAt: Date.now() });
}

test('未启用 + 未绑定的目录不是团队工作区', () => {
  const workspace = makeWorkspace();
  try {
    assert.equal(isWorkspaceEnabled(workspace), false);
    assert.equal(workspaceIsActive(workspace), false);
    assert.equal(readProjectBinding(workspace), null);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('只开开关不绑项目 → 不算激活（避免注入空身份卡）', () => {
  const workspace = makeWorkspace();
  try {
    enableWorkspace(workspace);
    assert.equal(isWorkspaceEnabled(workspace), true);
    assert.equal(workspaceIsActive(workspace), false);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('开关 + 绑定齐了才算激活；关掉开关立刻失效', () => {
  const workspace = makeWorkspace();
  try {
    enableWorkspace(workspace);
    writeBinding(workspace);
    assert.equal(workspaceIsActive(workspace), true);
    assert.deepEqual(readProjectBinding(workspace)?.projectId, 'p_test');

    disableWorkspace(workspace);
    assert.equal(isWorkspaceEnabled(workspace), false);
    assert.equal(workspaceIsActive(workspace), false);
    // 关开关不该动项目绑定
    assert.deepEqual(readProjectBinding(workspace)?.projectId, 'p_test');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('坏掉的绑定文件按"没有绑定"处理，不抛错', () => {
  const workspace = makeWorkspace();
  try {
    enableWorkspace(workspace);
    fs.writeFileSync(projectBindingPath(workspace), '{ this is not json', 'utf8');
    assert.equal(readProjectBinding(workspace), null);
    assert.equal(workspaceIsActive(workspace), false);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('会话在子目录里也能归属到团队工作区', () => {
  const workspace = makeWorkspace();
  const nested = path.join(workspace, '论文', '初稿');
  try {
    fs.mkdirSync(nested, { recursive: true });
    enableWorkspace(workspace);
    writeBinding(workspace);

    // 向上找：从子目录一路找到工作区根
    assert.equal(isWorkspaceEnabled(workspace), true);
    const found = matchWorkspace(nested, [workspace]);
    assert.equal(found, workspace);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('matchWorkspace 命中最近祖先，不串到兄弟目录', () => {
  const root = makeWorkspace();
  try {
    const childA = path.join(root, 'a');
    const childB = path.join(root, 'b');
    fs.mkdirSync(childA, { recursive: true });
    fs.mkdirSync(childB, { recursive: true });

    assert.equal(matchWorkspace(path.join(childA, 'x'), [root, childA]), childA);
    assert.equal(matchWorkspace(path.join(childB, 'x'), [root, childA]), root);
    assert.equal(matchWorkspace(path.join(root, 'other'), [childA, childB]), null);
    assert.equal(matchWorkspace('', [root]), null);
    assert.equal(matchWorkspace(root, []), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('escapeData 挡住标签闭合与 {{ 插值', () => {
  assert.equal(escapeData('<b>x</b>'), '&lt;b&gt;x&lt;/b&gt;');
  assert.equal(escapeData('a & b'), 'a &amp; b');
  assert.equal(escapeData('{{name}}'), '&#123;&#123;name}}');
  assert.equal(escapeData('<>'.replace('<', '&').replace('>', '<')), '&amp;&lt;');
});

test('身份卡包含项目名、队友在线状态，且数据被转义', () => {
  const card = buildIdentityCard({
    status: {
      project: { projectId: 'p_1', name: '<国赛>' },
      node: { displayName: '张三', memberId: 'm_me' },
    },
    members: [
      { memberId: 'm_me', displayName: '张三', role: 'leader', connection: 'connected', presence: 'present' },
      { memberId: 'm_2', displayName: '李四', role: 'member', connection: 'disconnected', presence: 'away' },
    ],
    workspaceDir: 'D:\\ws',
    toolNames: ['team_status'],
  });
  assert.match(card, /&lt;国赛&gt;/);
  assert.match(card, /李四/);
  assert.match(card, /离线/);
  assert.match(card, /team_status/);
});

test('卡片整体包在 team-context 里，没有项目时不注入', () => {
  const empty = buildIdentityCard({ status: { project: null }, members: [], workspaceDir: 'x', toolNames: [] });
  assert.equal(empty, '');
  assert.equal(formatSessionCard(empty, null), '');

  const card = formatSessionCard('正文', { text: '有 2 条未读' }, 2000);
  assert.match(card, /^<team-context/);
  assert.match(card, /<\/team-context>$/);
  assert.match(card, /有 2 条未读/);
});

test('身份卡会列出待处理的算力征集，并提示先问主人再 team_compute_decide', () => {
  const card = formatSessionCard(
    '正文',
    {
      text: '',
      compute: {
        pending: 1,
        requests: [
          { requestId: 'cr_test1', fromName: '甲', cpu: 2, memoryMb: 1024, purpose: '跑仿真' },
        ],
      },
    },
    2000,
  );
  assert.match(card, /算力征集/);
  assert.match(card, /cr_test1/);
  assert.match(card, /跑仿真/);
  assert.match(card, /team_compute_decide/);
  assert.match(card, /先问主人/);
});

test('卡片超预算会被截断但仍然闭合标签', () => {
  const card = formatSessionCard('x'.repeat(5000), null, 300);
  assert.ok(card.length <= 300);
  assert.match(card, /^<team-context/);
  assert.match(card, /<\/team-context>$/);
});

test('工具定义齐全：名字、必填参数、输出渲染都对', () => {
  const tools = createTeamTools({ endpoint: 'http://127.0.0.1:7788' });
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    'team_compute_decide',
    'team_compute_request',
    'team_conflict_preview',
    'team_conflict_resolve',
    'team_inbox',
    'team_ledger_append',
    'team_list_changes',
    'team_pull',
    'team_remind',
    'team_status',
    'team_submit',
  ]);
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 0);
    assert.equal(typeof tool.execute, 'function');
    assert.equal(typeof tool.output.render, 'function');
    assert.deepEqual(tool.output.render({}, { ok: true }), [
      { type: 'text', text: '{\n  "ok": true\n}' },
    ]);
  }
  const submit = tools.find((tool) => tool.name === 'team_submit')!;
  assert.deepEqual(submit.parameters.required, ['message']);
  assert.equal(submit.parameters.additionalProperties, false);
});

test('工具在缺参数时就地报错，不做无意义请求', async () => {
  const tools = createTeamTools({ endpoint: 'http://127.0.0.1:1' });
  const submit = tools.find((tool) => tool.name === 'team_submit')!;
  // 空 message 应该在本地就被拦下（不会走到网络）
  await assert.rejects(() => submit.execute({ message: '  ' }), /提交说明不能为空/);
});

test('appendLineOnce 幂等，不会重复写同一行', () => {
  const dir = makeWorkspace('tp-ign-');
  const file = path.join(dir, '.gitignore');
  try {
    assert.equal(appendLineOnce(file, '.team/'), true);
    assert.equal(appendLineOnce(file, '.team/'), false);
    assert.equal(fs.readFileSync(file, 'utf8').trim(), '.team/');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readJsonSafe 对坏文件返回 null 而不是抛错', () => {
  const dir = makeWorkspace('tp-json-');
  const file = path.join(dir, 'bad.json');
  try {
    fs.writeFileSync(file, 'not json', 'utf8');
    assert.equal(readJsonSafe(file), null);
    assert.equal(readJsonSafe(path.join(dir, 'missing.json')), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
