/**
 * 插件端到端测试：真 teamd + 假 DSH 宿主，验证**该接入时确实接入了**。
 *
 * 前面的测试都在守"不该接入时绝不接入"，这个守另一半：
 * 当会话 cwd 落在已启用且已绑定项目的工作区、且 teamd 正在服务它时，
 * 必须注入非空身份卡 + 注册齐七个 team_* 工具。
 *
 * 少了这条，最坏的故障是"面板一切正常、开关也是开的，但会话里什么都没有"——
 * 静默失效，用户完全无法自查。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';

import { makeTempDir, mkdirp, removeTree } from '../../packages/platform/file.ts';
import { TeamdSupervisor } from '../../plugin/lib/teamd.js';
import { enableWorkspace } from '../../plugin/lib/binding.js';
import { requestJson } from '../../plugin/lib/util.js';
import { apply } from '../../plugin/index.js';

const REPO = path.resolve(import.meta.dirname, '..', '..');

/** 找一个空闲端口。 */
async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as net.AddressInfo;
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

/** 最小假宿主：记录监听器与 effect 清理器、可按事件派发。 */
function makeHost() {
  const listeners = new Map<string, Array<(payload: unknown) => unknown>>();
  const effects: Array<() => void> = [];
  const ctx = {
    on(event: string, fn: (payload: unknown) => unknown) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {};
    },
    get(_name: string) {
      return undefined;
    },
    inject(_names: string[], _callback: unknown) {
      // 不装配 webServer
    },
    /** Cordis 的清理机制：回调返回 disposer。 */
    effect(callback: () => unknown) {
      const disposer = callback();
      if (typeof disposer === 'function') effects.push(disposer as () => void);
      return disposer;
    },
    async emit(event: string, payload: unknown) {
      for (const fn of listeners.get(event) ?? []) await fn(payload);
    },
    /** 模拟插件卸载。 */
    unload() {
      for (const disposer of effects.splice(0)) disposer();
    },
  };
  return ctx;
}

/** 造一个假 agent，记录注入的卡片与工具。 */
function makeAgent(cwd: string, cards: string[], tools: string[]) {
  return {
    session: { id: `s_${Math.random().toString(16).slice(2)}`, header: { cwd } },
    ctx: {
      systemPrompt: {
        context(options: { text: string }) {
          cards.push(options.text);
          return () => {
            const index = cards.indexOf(options.text);
            if (index >= 0) cards.splice(index, 1);
          };
        },
      },
      tools: {
        register(definition: { name: string }) {
          tools.push(definition.name);
          return () => {
            const index = tools.indexOf(definition.name);
            if (index >= 0) tools.splice(index, 1);
          };
        },
      },
    },
  };
}

test('团队工作区 + teamd 在线 ⇒ 注入身份卡且注册齐七个工具', async () => {
  const root = makeTempDir('team-e2e-');
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'project');
  const other = path.join(root, 'other-project');
  mkdirp(dataDir);
  mkdirp(workspace);
  mkdirp(other);

  const port = await freePort();
  const manager = new TeamdSupervisor({ repoPath: REPO, port, dataDir });
  const host = makeHost();
  try {
    // 起 teamd 并建项目
    const started = await manager.ensureRunning(workspace);
    assert.equal(started.ok, true, started.error ?? '');
    const created = await requestJson(`http://127.0.0.1:${port}`, '/api/projects', {
      method: 'POST',
      body: { name: '2026 数模国赛', displayName: '张三' },
      timeoutMs: 5000,
    });
    assert.ok(created?.project?.projectId);

    // 打开二级开关
    enableWorkspace(workspace);

    // 装插件（autoResume 关掉：由测试自己控制 teamd 生命周期）
    apply(host as never, {
      enabled: true,
      port,
      dataDir,
      autoResume: false,
      diagnostics: false,
      capture: false,
    });

    // 1) 团队工作区里的会话：接入
    const cards: string[] = [];
    const tools: string[] = [];
    await host.emit('agent/created', {
      agent: makeAgent(workspace, cards, tools),
      source: 'startup',
    });
    assert.equal(cards.length, 1, '应注入一张身份卡');
    assert.match(cards[0]!, /^<team-context/);
    assert.match(cards[0]!, /2026 数模国赛/, '卡片里应有项目名');
    assert.match(cards[0]!, /张三/, '卡片里应有自己的显示名');

    const expected = [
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
    ];
    assert.deepEqual([...tools].sort(), expected);

    // 1b) 恢复/压缩后新建的 agent 也必须重新注入：
    // DSH 的 runtime context 按 agent 注册；旧会话恢复时若跳过，会永远拿不到身份卡与工具。
    for (const source of ['resume', 'compact'] as const) {
      const resumedCards: string[] = [];
      const resumedTools: string[] = [];
      const resumedAgent = makeAgent(workspace, resumedCards, resumedTools);
      await host.emit('agent/created', { agent: resumedAgent, source });
      assert.equal(resumedCards.length, 1, `${source} 会话应注入身份卡`);
      assert.deepEqual([...resumedTools].sort(), expected, `${source} 会话应注册齐 team_* 工具`);
      await host.emit('agent/disposed', { agent: resumedAgent });
      assert.deepEqual(resumedTools, [], `${source} 会话结束后应撤掉工具`);
    }

    // 2) 别的目录里的会话：完全干净
    const otherCards: string[] = [];
    const otherTools: string[] = [];
    await host.emit('agent/created', {
      agent: makeAgent(other, otherCards, otherTools),
      source: 'startup',
    });
    assert.deepEqual(otherCards, []);
    assert.deepEqual(otherTools, []);

    // 3) 会话结束要撤掉工具，不留悬挂注册
    const disposeCards: string[] = [];
    const disposeTools: string[] = [];
    const sessionAgent = makeAgent(workspace, disposeCards, disposeTools);
    await host.emit('agent/created', { agent: sessionAgent, source: 'startup' });
    assert.equal(disposeTools.length, 11);
    await host.emit('agent/disposed', { agent: sessionAgent });
    assert.deepEqual(disposeTools, []);
    assert.deepEqual(disposeCards, []);

    // 4) 插件卸载要撤掉所有活着的会话能力，不留悬挂注册或泄漏的子进程
    assert.equal(tools.length, 11, '卸载前第一个会话应还挂着 11 个工具');
    host.unload();
    assert.deepEqual(tools, [], '插件卸载后应撤掉所有会话的工具');
  } finally {
    host.unload();
    await manager.stop().catch(() => {});
    removeTree(root);
  }
});

test('teamd 不在线时，即使工作区已启用也不注册工具（不留不可用工具）', async () => {
  const root = makeTempDir('team-e2e-off-');
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'project');
  mkdirp(dataDir);
  mkdirp(workspace);
  const port = await freePort();
  const host = makeHost();
  try {
    enableWorkspace(workspace);
    fs.mkdirSync(path.join(workspace, '.team'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.team', 'project.json'),
      JSON.stringify({ projectId: 'p_x', name: '国赛', createdAt: 1 }),
      'utf8',
    );

    apply(host as never, { enabled: true, port, autoResume: false, diagnostics: false });

    const cards: string[] = [];
    const tools: string[] = [];
    await host.emit('agent/created', { agent: makeAgent(workspace, cards, tools), source: 'startup' });
    assert.deepEqual(cards, []);
    assert.deepEqual(tools, []);
  } finally {
    host.unload();
    removeTree(root);
  }
});
