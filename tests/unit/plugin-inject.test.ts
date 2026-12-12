/**
 * 插件编排层的单元测试（用假的 Cordis ctx，不碰真进程）。
 *
 * 这里守的是"**不该接入时绝不接入**"：工作区没开开关、目录不是团队工作区、
 * teamd 没起，这三种情况都必须一个工具都不注册、一个字都不注入。
 * 之前"所有会话都多一堆工具"就是因为这条不变量不存在。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply, findTeamWorkspace, samePath, textOfContent } from '../../plugin/index.js';
import { escapeData, formatSessionCard } from '../../plugin/lib/card.js';
import { enableWorkspace, projectBindingPath } from '../../plugin/lib/binding.js';
import { writeJsonAtomic } from '../../plugin/lib/util.js';

/** 测试配置：关掉自动拉起 teamd，避免在单测里 spawn 进程。 */
const TEST_CONFIG = { enabled: true, port: 1, diagnostics: false, autoResume: false };

/** 一个最小的假 Cordis ctx：只记录监听器，其余服务按需返回。 */
function makeCtx() {
  const listeners = new Map<string, Array<(payload: unknown) => unknown>>();
  const ctx = {
    on(event: string, fn: (payload: unknown) => unknown) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {
        listeners.set(
          event,
          (listeners.get(event) ?? []).filter((item) => item !== fn),
        );
      };
    },
    get(_name: string) {
      return undefined;
    },
    inject(_names: string[], _callback: unknown) {
      // 单测不装配 webServer
    },
    async emit(event: string, payload: unknown) {
      for (const fn of listeners.get(event) ?? []) await fn(payload);
    },
    listenerCount(event: string) {
      return (listeners.get(event) ?? []).length;
    },
  };
  return ctx;
}

/** 造一个假 agent：带 session.id / session.header.cwd + 作用域服务记录器。 */
function makeAgent(cwd: string | undefined, cardSink: string[], toolSink: string[]) {
  return {
    session: { id: `s_${Math.random().toString(16).slice(2)}`, header: { cwd } },
    ctx: {
      systemPrompt: {
        context(options: { text: string }) {
          cardSink.push(options.text);
          return () => {
            const index = cardSink.indexOf(options.text);
            if (index >= 0) cardSink.splice(index, 1);
          };
        },
      },
      tools: {
        register(definition: { name: string }) {
          toolSink.push(definition.name);
          return () => {
            const index = toolSink.indexOf(definition.name);
            if (index >= 0) toolSink.splice(index, 1);
          };
        },
      },
    },
  };
}

function makeWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tp-plugin-'));
}

test('enabled=false 时完全不挂监听（一级开关关掉就是彻底不动）', () => {
  const ctx = makeCtx();
  apply(ctx as never, { enabled: false });
  assert.equal(ctx.listenerCount('agent/created'), 0);
  assert.equal(ctx.listenerCount('session/event'), 0);
  assert.equal(ctx.listenerCount('agent/turn-stopping'), 0);
});

test('普通目录的会话：不注入、不注册工具', async () => {
  const plain = makeWorkspace();
  const ctx = makeCtx();
  try {
    apply(ctx as never, TEST_CONFIG);
    const cards: string[] = [];
    const tools: string[] = [];
    await ctx.emit('agent/created', { agent: makeAgent(plain, cards, tools), source: 'startup' });
    assert.deepEqual(cards, []);
    assert.deepEqual(tools, []);
  } finally {
    fs.rmSync(plain, { recursive: true, force: true });
  }
});

test('开了开关但 teamd 没起：仍然不注册工具（宁可没有，也不给不可用的工具）', async () => {
  const workspace = makeWorkspace();
  const ctx = makeCtx();
  try {
    enableWorkspace(workspace);
    writeJsonAtomic(projectBindingPath(workspace), { projectId: 'p_x', name: '国赛', createdAt: 1 });
    apply(ctx as never, TEST_CONFIG);
    const cards: string[] = [];
    const tools: string[] = [];
    await ctx.emit('agent/created', { agent: makeAgent(workspace, cards, tools), source: 'startup' });
    assert.deepEqual(cards, []);
    assert.deepEqual(tools, []);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('findTeamWorkspace：从子目录向上找到最近的启用工作区', () => {
  const workspace = makeWorkspace();
  const nested = path.join(workspace, '论文', '初稿');
  try {
    fs.mkdirSync(nested, { recursive: true });
    assert.equal(findTeamWorkspace(nested), null);
    enableWorkspace(workspace);
    assert.equal(findTeamWorkspace(nested), workspace);
    assert.equal(findTeamWorkspace(workspace), workspace);
    assert.equal(findTeamWorkspace(undefined), null);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('无关目录下的会话不会被误接', () => {
  const workspace = makeWorkspace();
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-other-'));
  try {
    enableWorkspace(workspace);
    assert.equal(findTeamWorkspace(other), null);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('samePath 在 Windows 上大小写不敏感', () => {
  if (process.platform !== 'win32') return;
  assert.equal(samePath('C:\\Work\\Proj', 'c:\\work\\proj'), true);
  assert.equal(samePath('C:\\Work\\A', 'C:\\Work\\B'), false);
});

test('textOfContent 支持字符串 / 块数组 / 对象三种形状', () => {
  assert.equal(textOfContent('hi'), 'hi');
  assert.equal(textOfContent([{ text: 'a' }, 'b']), 'a\nb');
  assert.equal(textOfContent({ text: 'c' }), 'c');
  assert.equal(textOfContent(null), '');
});

test('注入文本里出现 {{ }} 与 HTML 时被转义（不会拖垮 prompt 组装）', () => {
  const identity = escapeData('<team>{{x}}</team>');
  assert.equal(identity, '&lt;team&gt;&#123;&#123;x}}&lt;/team&gt;');
  const card = formatSessionCard(identity, null, 2000);
  assert.match(card, /^<team-context/);
  assert.doesNotMatch(card, /<team>/);
  assert.match(card, /&#123;&#123;x}}/);
});
